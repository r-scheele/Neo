import "./support/block-network";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import tls from "node:tls";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { prepareRead, readEvidence, type ReadOperation, type ReadPolicy, type ReadRequest } from "../src/neo-core/firecrawl-http";
import { createFirecrawlReadService, createFirecrawlSettlement, registerFirecrawlQueue } from "../src/neo-core/firecrawl-reads";
import type { ProviderManifest } from "../src/neo-core/provider-manifest";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { releaseOperatingReservation } from "../src/shared/costs/budgets";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { getOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { readQueueTrace } from "../src/shared/queue-observability";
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
  revision: "synthetic-policy-v1", sources: [{ host: "public.example", path: "/approved", standardRate: true }],
  prices: { search: 2, map: 1, scrape: 1, extract: 5, crawl: 1, batch: 1 },
  limits: {
    pages: 4, depth: 2, results: 5, bytes: 4096, timeoutMs: 1000, durationMs: 15_000, polls: 8,
    concurrency: 4, taskPages: 30, taskCredits: 100, workspaceCredits: 100, providerCredits: 100, workspaceCacheHits: 5,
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
    tariff: "unknown", limits: { requestsPerMinute: 60, timeoutMs: 1000 },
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
  for (const [id, env, origin, enabled, policyRef] of [
    ["fc-live", "test", "https://provider.example", true, policy.revision],
    ["fc-production", "production", ORIGIN, true, policy.revision],
    ["fc-staging", "staging", ORIGIN, true, policy.revision],
    ["fc-off", "test", ORIGIN, false, policy.revision],
    ["fc-unpinned", "test", ORIGIN, true, "synthetic-other-v1"],
  ] as const) {
    await db.execute("INSERT INTO neo_provider_targets(id,provider_id,target_key,environment) VALUES ($1,'fc-def',$1,$2)", [id, env]);
    await db.execute(`INSERT INTO neo_provider_revisions
      (id,target_id,revision,source,schema_version,digest,manifest,reason,changed_fields)
      VALUES ($1,$1,1,'direct','neo-provider-manifest-v1',$2,$3::jsonb,'configuration','[]')`,
    [id, "c".repeat(64), JSON.stringify({ ...manifest, environment: env, endpoints: [{ key: "api", origin }],
      operations: manifest.operations.map((operation) => ({ ...operation, enabled, policyRef })) })]);
  }
});
beforeEach(async () => {
  await db.execute("DELETE FROM outbox_commands WHERE domain='neo-firecrawl'");
  await db.execute("DELETE FROM neo_firecrawl_reads");
  await db.execute("DELETE FROM neo_firecrawl_credit_buckets");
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
function service(settings = policy, opts: { database?: AppDatabase; credential?: string; requiresKey?: boolean; allowed?: () => boolean; revision?: string;
  environment?: "production" | "staging" | "test"; participantUserId?: string; resolverFails?: () => boolean;
  currentPolicy?: () => ReadPolicy } = {}) {
  return createFirecrawlReadService(opts.database ?? db, {
    environment: opts.environment ?? "test", now: () => clock,
    resolveCredential: async (reference) => {
      if (opts.resolverFails?.()) throw new Error("Synthetic secret provider unavailable.");
      return reference === "synthetic-key-ref" ? opts.credential : undefined;
    },
    authorize: async () => opts.allowed?.() === false ? undefined : {
      policy: opts.currentPolicy?.() ?? settings,
      revisionId: opts.revision ?? (opts.credential || opts.requiresKey ? "fc-v2" : "fc-v1"),
      participantUserId: opts.participantUserId,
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
    else if (path === "/v2/map") reply(res, { success: true, links: [{ url: SOURCE }] });
    else reply(res, { success: true, data: { ...page(), json: Array.isArray(body.formats) && body.formats.length === 2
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
    assert.equal(result.costBasis, input.operation === "search" ? "measured" : "estimated");
    assert.equal(result.credits, input.operation === "extract" ? 5 : input.operation === "search" ? 2 : 1);
    assert.deepEqual(await db.queryOne(`SELECT state,quantity,amount_minor FROM neo_cost_events WHERE source_operation_id=$1`,
      [submitted.id]), { state: "missing", quantity: `${result.credits}.000000000000000000`, amount_minor: null });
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
  assert.deepEqual(calls[0]!.body.includeDomains, ["public.example"]);
  assert.equal(calls[1]!.body.ignoreCache, true);
  assert.equal(calls[2]!.body.maxAge, 0);
  assert.equal(calls[2]!.body.timeout, 1000);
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
    if (mode === 6) res.writeHead(429, { "retry-after": "1" }).end(JSON.stringify({ success: false, error: "Request rate limit exceeded" }));
  });
  const instance = service({ ...policy, limits: { ...policy.limits, concurrency: 10 } }, { credential: SECRET });
  for (mode = 0; mode <= 6; mode++) {
    const request = { operation: "crawl", url: SOURCE, limit: 1, depth: 1 } as const;
    const id = `attempt-${mode}`;
    const submitted = await instance.submit(workspace, id, request);
    const completed = await work(instance);
    const result = await instance.get(workspace, submitted.id, request);
    assert.equal(result?.state, mode === 6 ? "failed" : "unknown");
    if (mode === 0 || mode === 1) assert.equal(result?.reason, "redirect");
    assert.equal((await instance.submit(workspace, id, request)).id, submitted.id);
    assert.equal((await work(instance)).outbox, undefined);
    assert.equal(calls.length, mode + 1);
    assert.equal(calls[mode]!.path, "/v2/crawl");
    assert.equal(calls[mode]!.authorization, `Bearer ${SECRET}`);
    assert.equal(completed.outbox?.status, "completed");
    assert.doesNotMatch(JSON.stringify(completed.outbox), /synthetic-firecrawl-test-key|apples cost 12/);
    const traceId = completed.outbox.traceId;
    const trace = await readQueueTrace(db, workspace.workspaceId, traceId, { requireWorkspace: true });
    assert.ok(trace, "the settled Firecrawl command must be visible in the durable trace");
    assert.equal(trace.traceId, traceId);
    assert.ok(trace.stages.some(({ kind, status, attempts }) =>
      kind === "outbox_command" && status === "completed" && attempts === 1));
    const events = await db.query("SELECT * FROM platform_lifecycle_events WHERE trace_id=$1", [traceId]);
    assert.doesNotMatch(JSON.stringify({ trace, events }), /synthetic-firecrawl-test-key|apples cost 12/);
  }
});

test("oversize, slow, malformed, schema-invalid, unknown-cost and redirected source responses fail closed", async (t) => {
  let mode = 0;
  const calls = await fake(t, (_call, res) => {
    if (mode === 0) return void res.end("x".repeat(8200));
    if (mode === 1) {
      const timer = setTimeout(() => reply(res, { success: true, creditsUsed: 1,
        data: { ...page(), json: { amount: 12 } } }), 2100);
      res.once("close", () => clearTimeout(timer));
      return;
    }
    if (mode === 2) return void res.end("{broken");
    if (mode === 3) return reply(res, { success: true, creditsUsed: 1, data: { ...page(), json: { amount: "12" } } });
    if (mode === 4) return reply(res, { success: true, creditsUsed: 6, data: page() });
    if (mode === 5) return reply(res, { success: true, creditsUsed: 1, data: {
      ...page(), metadata: { sourceURL: SOURCE, url: `${SOURCE}/redirected`, statusCode: 200 },
    } });
    reply(res, { success: true, creditsUsed: 1, data: { ...page(), json: { amount: 999 } } });
  });
  const instance = service({ ...policy, limits: { ...policy.limits, concurrency: 10, timeoutMs: 1000, operationCredits: { ...policy.limits.operationCredits, extract: 100 } } });
  const request = { operation: "extract", url: SOURCE, schemaRevision: "amount-v1", fields: { amount: "number" } } as const;
  const reasons = ["bytes", "timeout", "malformed", "schema", "cost", "redirect", "schema"];
  for (const [i, reason] of reasons.entries()) {
    mode = i;
    const submitted = await instance.submit(workspace, `response-${i}`, request);
    await work(instance);
    const result = await instance.get(workspace, submitted.id, request);
    assert.equal(result?.reason, reason);
    assert.deepEqual(result?.evidence, []);
    assert.equal(calls.length, i + 1);
  }
});

test("crawl resumes after a fresh database connection, honors Retry-After and resumes the stored page cursor", async (t) => {
  let polls = 0;
  const calls = await fake(t, ({ method, path }, res) => {
    if (method === "POST") return reply(res, { success: true, id: "synthetic-crawl" });
    if (path.endsWith("/errors")) return reply(res, { errors: [], robotsBlocked: [] });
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
  assert.deepEqual(calls.map(({ method }) => method), ["POST", "GET", "GET", "GET", "GET"]);
  assert.equal(calls[0]!.body.ignoreRobotsTxt, false);
  assert.equal(calls[0]!.body.allowExternalLinks, false);
  assert.equal(calls[0]!.body.maxDiscoveryDepth, 1);
});

for (const [input, route] of [
  [{ operation: "crawl", url: SOURCE, limit: 1, depth: 1 }, "/v2/crawl"],
  [{ operation: "batch", urls: [SOURCE] }, "/v2/batch/scrape"],
] satisfies [ReadRequest, string][]) {
  for (const ackLost of [false, true]) {
    test(`${input.operation} job ID survives ${ackLost ? "a lost acknowledgement" : "a rejected write"}`, async (t) => {
      const jobId = "accepted-job";
      const calls = await fake(t, ({ method, path }, res) => {
        if (method === "POST") return reply(res, { success: true, id: jobId });
        if (path.endsWith("/errors")) return reply(res, { errors: [], robotsBlocked: [] });
        reply(res, { status: "completed", total: 1, completed: 1, creditsUsed: 1, data: [page()] });
      });
      const instance = service();
      const read = await instance.submit(workspace, "recover-job", input);
      const execute = db.execute.bind(db);
      let writes = 0;
      t.mock.method(db, "execute", async (sql: string, params?: unknown[]) => {
        if (!sql.includes("SET state='polling', provider_job_id=") || ++writes !== 1) return execute(sql, params);
        if (ackLost) await execute(sql, params);
        throw Object.assign(new Error("Synthetic job-ID save interruption."), { code: ackLost ? "ECONNRESET" : "40001" });
      });
      const start = (await work(instance)).outbox;
      assert.equal(start?.status, "pending");
      assert.equal(writes, 2);
      assert.deepEqual(await db.queryOne(
        "SELECT state,provider_job_id,used_credits FROM neo_firecrawl_reads WHERE id=$1", [read.id]),
      { state: "polling", provider_job_id: jobId, used_credits: null });
      assert.deepEqual(calls.map(({ method, path }) => [method, path]), [["POST", route]]);

      const peer = await peerDatabase(t);
      clock = Date.parse(start.nextAttemptAt) + 1;
      const resumed = service(policy, { database: peer });
      assert.equal((await work(resumed, peer)).outbox?.status, "completed");
      assert.deepEqual(calls.map(({ method, path }) => [method, path]), [
        ["POST", route], ["GET", `${route}/${jobId}`],
        ...(input.operation === "crawl" ? [["GET", `${route}/${jobId}/errors`]] : []),
      ]);
      const result = await resumed.get(workspace, read.id);
      assert.equal(result?.state, "complete");
      assert.equal(result.providerReference, jobId);
      assert.equal(result.credits, 1);
    });
  }
}

test("recovering an accepted job ID does not restart polling after participant erasure", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, { success: true, id: "accepted-before-erasure" }));
  const participant = await createUser(db, { phoneNumber: "+2348050000647" });
  const peer = await peerDatabase(t);
  const instance = service(policy, { participantUserId: participant.id });
  const read = await instance.submit(workspace, "erase-before-job-save", crawlOne);
  const execute = db.execute.bind(db);
  let writes = 0;
  t.mock.method(db, "execute", async (sql: string, params?: unknown[]) => {
    if (!sql.includes("SET state='polling', provider_job_id=") || ++writes !== 1) return execute(sql, params);
    await peer.execute("UPDATE users SET identity_state='erased' WHERE id=$1", [participant.id]);
    throw Object.assign(new Error("Synthetic job-ID save interruption."), { code: "40001" });
  });
  assert.equal((await work(instance)).outbox?.status, "completed");
  assert.equal(writes, 2);
  assert.deepEqual(await db.queryOne(
    "SELECT state,provider_job_id,used_credits,request_json FROM neo_firecrawl_reads WHERE id=$1", [read.id]),
  { state: "unknown", provider_job_id: null, used_credits: null, request_json: null });
  clock += 1000;
  assert.equal((await work(instance)).outbox, undefined);
  assert.deepEqual(calls.map(({ method }) => method), ["POST"]);
});

test("partial batch preserves only validated evidence and a foreign job cursor is refused", async (t) => {
  let badCursor = false;
  await fake(t, ({ method, path }, res) => {
    if (method === "POST") return reply(res, { success: true, id: badCursor ? "crawl-id" : "batch-id" });
    if (badCursor) return reply(res, { status: "completed", creditsUsed: 2, total: 2, completed: 2, data: [page()],
      next: `${ORIGIN}/v2/crawl/other-id?skip=1` });
    assert.equal(path, "/v2/batch/scrape/batch-id");
    reply(res, { status: "completed", creditsUsed: 2, total: 2, completed: 2, data: [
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
  const changed = service({ ...policy, sources: [...policy.sources, { host: "second.example", path: "/", standardRate: true }] });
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
    await db.execute("DELETE FROM neo_firecrawl_credit_buckets");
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
  assert.equal((await instance.get(workspace, first.id, input))?.state, "unknown");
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
  const input = { operation: "crawl", url: SOURCE, limit: 1, depth: 1 } as const;
  const job = await instance.submit(workspace, "throttled", input);
  await work(instance);
  clock += 300;
  await work(instance);
  clock += 1000;
  await work(instance);
  clock += 1000;
  assert.equal((await work(instance)).outbox, undefined);
  assert.equal((await instance.get(workspace, job.id, input))?.reason, "retry_after");
  assert.equal((await instance.get(workspace, job.id, input))?.credits, null);
  assert.deepEqual(calls.map(({ method }) => method), ["POST", "GET", "GET"]);
});

const scrape = { operation: "scrape", url: SOURCE } as const;
const crawlOne = { operation: "crawl", url: SOURCE, limit: 1, depth: 1 } as const;

test("live gate rejects staging, production and live origins, and requires an enabled pinned operation", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, {}));
  for (const [revision, environment] of [
    ["fc-production", "production"], ["fc-staging", "staging"], ["fc-live", "test"],
    ["fc-off", "test"], ["fc-unpinned", "test"],
  ] as const) {
    await assert.rejects(service(policy, { revision, environment }).submit(workspace, revision, scrape), { code: "disabled" });
  }
  assert.equal(calls.length, 0);
  assert.equal((await db.query("SELECT id FROM neo_firecrawl_reads")).length, 0);
});

test("run and get recheck the pinned source policy, and a changed request cannot reuse a request ID", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  let settings = policy;
  const instance = service(policy, { currentPolicy: () => settings });
  const ready = await instance.submit(workspace, "policy-before-get", scrape);
  await work(instance);
  await assert.rejects(instance.submit(workspace, "policy-before-get", { ...scrape, url: `${SOURCE}/different` }), { code: "conflict" });
  const pending = await instance.submit(workspace, "policy-before-run", { ...scrape, url: `${SOURCE}/second` });
  settings = { ...policy, sources: [...policy.sources, { host: "other.example", path: "/", standardRate: true }] };
  await assert.rejects(instance.get(workspace, ready.id), { code: "denied" });
  await work(instance);
  assert.equal((await db.queryOne("SELECT reason FROM neo_firecrawl_reads WHERE id=$1", [pending.id]))?.reason, "denied");
  assert.equal(calls.length, 1);
});

test("a secret resolver error releases a queued hold before the start marker", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, {}));
  const instance = service(policy, { requiresKey: true, resolverFails: () => true });
  const job = await instance.submit(workspace, "resolver-error", scrape);
  await work(instance);
  const result = await instance.get(workspace, job.id);
  assert.equal(result?.costBasis, "waived");
  assert.equal(result.credits, 0);
  assert.equal(calls.length, 0);
});

test("a write fault before the start marker retries the queue without a provider request", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const instance = service();
  const job = await instance.submit(workspace, "marker-fault", scrape);
  const execute = db.execute.bind(db);
  let failed = false;
  t.mock.method(db, "execute", async (sql: string, params?: unknown[]) => {
    if (!failed && sql.includes("SET state='starting'")) {
      failed = true;
      throw new Error("Synthetic database write interruption.");
    }
    return execute(sql, params);
  });
  const attempt = await work(instance);
  assert.equal(attempt.outbox?.status, "retry");
  assert.equal(calls.length, 0);
  clock = Date.parse(attempt.outbox.nextAttemptAt) + 1;
  await work(instance);
  assert.equal((await instance.get(workspace, job.id))?.state, "complete");
  assert.equal(calls.length, 1);
});

test("documented refusal releases the hold, while an ambiguous result holds across a UTC month boundary", async (t) => {
  let response = 402;
  const calls = await fake(t, (_call, res) => res.writeHead(response).end(JSON.stringify({ success: false, error: "Synthetic provider refusal." })));
  const settings = { ...policy, limits: { ...policy.limits, taskCredits: 1 } };
  const instance = service(settings);
  clock = Date.UTC(2026, 11, 31, 23, 59, 55);
  const refused = await instance.submit(workspace, "waived", crawlOne);
  await work(instance);
  assert.equal((await instance.get(workspace, refused.id))?.credits, 0);
  response = 502;
  const unknown = await instance.submit(workspace, "retain-hold", crawlOne);
  await work(instance);
  clock = Date.UTC(2027, 0, 1, 0, 0, 20);
  await assert.rejects(instance.submit(workspace, "new-month", crawlOne), { code: "budget" });
  const entry = await db.queryOne("SELECT state, request_json, source_addresses FROM neo_firecrawl_reads WHERE id=$1", [unknown.id]);
  assert.deepEqual(entry, { state: "unknown", request_json: null, source_addresses: [SOURCE] });
  assert.equal(calls.length, 2);
});

test("settled acquisition detail is pruned without removing the booked provider total", async (t) => {
  await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const instance = service();
  const job = await instance.submit(workspace, "prune-booked", scrape);
  await work(instance);
  const month = instant().slice(0, 7) + "-01";
  await db.execute(`UPDATE neo_firecrawl_reads SET booked_at=now()-interval '31 days',expires_at=now()-interval '31 days'
    WHERE id=$1`, [job.id]);
  clock += 31 * 24 * 60 * 60_000;
  await work();
  await work();
  assert.equal(await db.queryOne("SELECT id FROM neo_firecrawl_reads WHERE id=$1", [job.id]), undefined);
  assert.equal((await db.queryOne(`SELECT credits::int FROM neo_firecrawl_credit_buckets
    WHERE workspace_id IS NULL AND month=$1`, [month]))?.credits, 1);
});

test("booked credit resets by UTC month, and cache hits are capped and expire from serving", async (t) => {
  controlledDatabaseClock(t, db, () => instant());
  await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const settings = { ...policy, limits: { ...policy.limits, taskCredits: 1, workspaceCacheHits: 1 } };
  const instance = service(settings);
  // PostgreSQL also checks real time before storing cache results. Keep the fixture ahead of it.
  const newYear = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1);
  clock = newYear - 30 * 60_000;
  const initial = await instance.submit(workspace, "booked", scrape);
  await work(instance);
  assert.equal((await instance.submit(workspace, "cache-one", scrape)).cacheHit, true);
  await assert.rejects(instance.submit(workspace, "cache-two", scrape), { code: "budget" });
  assert.equal((await instance.get(workspace, initial.id))?.credits, 1);
  clock += 16 * 60_000;
  assert.equal(await instance.get(workspace, initial.id), undefined);
  await assert.rejects(instance.submit(workspace, "expired-cache", scrape), { code: "budget" });
  clock = newYear;
  assert.equal((await instance.submit(workspace, "new-month", scrape)).state, "queued");
});

test("an expired cache source cannot satisfy a new request with remaining allowance", async (t) => {
  await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const instance = service();
  const first = await instance.submit(workspace, "before-expiry", scrape);
  await work(instance);
  clock = Date.parse(first.expiresAt) + 1;
  const next = await instance.submit(workspace, "after-expiry", scrape);
  assert.equal(next.cacheHit, false);
  assert.equal(next.state, "queued");
});

test("serialized workers cannot poll the same claimed job concurrently", async (t) => {
  let count = 0;
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const began = new Promise<void>((resolve) => { started = resolve; });
  const calls = await fake(t, ({ method }, res) => {
    if (method === "POST") return reply(res, { success: true, id: "batch-lock" });
    count++;
    started();
    void pending.then(() => reply(res, { status: "completed", total: 1, completed: 1, creditsUsed: 1, data: [page()] }));
  });
  const instance = service();
  const job = await instance.submit(workspace, "worker-lock", { operation: "batch", urls: [SOURCE] });
  const command = (await work(instance)).outbox!;
  clock += 300;
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  t.after(() => peer.close());
  await peer.query("SELECT 1");
  const left = instance.run(command);
  await began;
  const right = service(policy, { database: peer }).run(command);
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    assert.equal(count, 1);
  } finally {
    release();
    await Promise.all([left, right]);
  }
  assert.deepEqual(calls.map(({ method }) => method), ["POST", "GET"]);
  assert.equal((await instance.get(workspace, job.id))?.state, "complete");
});

test("whole token evidence handles formatted numbers and refuses booleans", () => {
  const input = { operation: "extract", url: SOURCE, schemaRevision: "amount-v1", fields: { amount: "number" } } as const;
  for (const [value, text] of [[12, "cost 12."], [1200.5, "cost 1,200.50."], [0, "cost 0"], [-12, "cost -12"], [0.5, "cost .50"]] as const) {
    assert.deepEqual(readEvidence(input, policy, { ...page(SOURCE, text), json: { amount: value } }, instant()).data,
      { amount: value });
  }
  for (const [value, text] of [[1, "cost 12"], [2, "cost 12"], [200, "cost 1,200.50"], [12, "cost 12.30"], [12, "cost -12"],
    [50, "cost .50"], [2026, "2026-12-22"]] as const) {
    assert.throws(() => readEvidence(input, policy, { ...page(SOURCE, text), json: { amount: value } }, instant()), { code: "schema" });
  }
  assert.throws(() => prepareRead({ ...input, fields: { available: "boolean" } } as unknown as ReadRequest, policy), { code: "policy" });
});

test("pending crawl pages do not spend reply bytes repeatedly and failed error inspection leaves no cache", async (t) => {
  let polls = 0;
  const calls = await fake(t, ({ method, path }, res) => {
    if (method === "POST") return reply(res, { success: true, id: "errors-crawl" });
    if (path.endsWith("/errors")) return void res.writeHead(502).end();
    polls++;
    reply(res, { status: polls < 3 ? "scraping" : "completed", total: 1, completed: 1, creditsUsed: 1,
      data: [page(SOURCE, "Synthetic page ".repeat(48))] });
  });
  const instance = service({ ...policy, limits: { ...policy.limits, bytes: 1024 } });
  const job = await instance.submit(workspace, "pending-crawl", crawlOne);
  await work(instance);
  for (let i = 0; i < 3; i++) {
    clock += 600;
    await work(instance);
  }
  const result = await instance.get(workspace, job.id);
  assert.equal(result?.reason, "completeness_unknown");
  assert.equal(result.state, "partial");
  assert.equal(result.evidence.length, 1);
  assert.equal(calls.filter(({ path }) => path.endsWith("/errors")).length, 1);
  assert.equal((await instance.submit(workspace, "new-crawl", crawlOne)).cacheHit, false);
});

test("crawl rejects non-progressing cursors and disallowed pages; batch rejects unrelated, failed and empty pages", async (t) => {
  let mode = "cursor";
  const calls = await fake(t, ({ method, path }, res) => {
    if (method === "POST") return reply(res, { success: true, id: "synthetic-job" });
    if (path.endsWith("/errors")) return reply(res, { errors: [{ url: `${SOURCE}/failed` }], robotsBlocked: [] });
    if (mode === "cursor") return reply(res, { total: 2, completed: 2, status: "completed", creditsUsed: 2, data: [page()],
      next: `${ORIGIN}/v2/crawl/synthetic-job?skip=0` });
    if (mode === "crawl") return reply(res, { total: 3, completed: 3, status: "completed", creditsUsed: 3,
      data: [page(), page("https://public.example/private"), page("https://child.public.example/approved")] });
    if (mode === "batch") return reply(res, { total: 3, completed: 3, status: "completed", creditsUsed: 3,
      data: [page(), page(`${SOURCE}/unrequested`), { ...page(`${SOURCE}/requested`),
        metadata: { ...page(`${SOURCE}/requested`).metadata, statusCode: 404 } }] });
    reply(res, { total: 0, completed: 0, status: "completed", creditsUsed: 0, data: [] });
  });
  const instance = service({ ...policy, sources: [
    ...policy.sources, { host: "child.public.example", path: "/approved", standardRate: true },
  ] });
  const variants = [
    ["cursor", { ...crawlOne, limit: 2 }, 0, "malformed"],
    ["crawl", { ...crawlOne, limit: 3 }, 1, "partial"],
    ["batch", { operation: "batch", urls: [SOURCE, `${SOURCE}/requested`, `${SOURCE}/third`] }, 1, "partial"],
    ["empty", { operation: "batch", urls: [SOURCE] }, 0, "partial"],
  ] as const;
  for (const [type, raw, kept, reason] of variants) {
    mode = type;
    const input: ReadRequest = raw.operation === "batch" ? { ...raw, urls: [...raw.urls] } : raw;
    const job = await instance.submit(workspace, type, input);
    await work(instance);
    clock += 300;
    await work(instance);
    const result = await instance.get(workspace, job.id, input);
    assert.equal(result?.reason, reason);
    assert.equal(result.evidence.length, kept);
    assert.equal(result.retrieval, kept ? "fresh" : "unavailable");
  }
  assert.equal(calls.filter(({ path }) => path.endsWith("/errors")).length, 1);
  assert.equal(calls.find(({ path }) => path === "/v2/crawl")?.body.allowSubdomains, false);
  assert.deepEqual(calls.find(({ path }) => path === "/v2/crawl")?.body.includePaths, ["^/approved(?:/|$)"]);
});

test("target 4xx and 5xx documents consume estimated credits without becoming evidence", async (t) => {
  let statusCode = 404;
  await fake(t, (_call, res) => reply(res, {
    success: true, data: { ...page(), metadata: { ...page().metadata, statusCode } },
  }));
  const instance = service();
  for (statusCode of [404, 503]) {
    const job = await instance.submit(workspace, `target-${statusCode}`, scrape);
    await work(instance);
    const result = await instance.get(workspace, job.id);
    assert.equal(result?.reason, "denied");
    assert.equal(result.credits, 1);
    assert.equal(result.costBasis, "estimated");
    assert.deepEqual(result.evidence, []);
  }
});

test("operator settles unknown reads, erasure requires full cost, and workspace deletion keeps anonymous provider holds", async (t) => {
  await fake(t, (_call, res) => res.writeHead(502).end());
  const owner = await createUser(db, { phoneNumber: "+2348050000632", roles: ["super_admin"] });
  const participant = await createUser(db, { phoneNumber: "+2348050000633" });
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, owner.phoneNumber)).token);
  const secret = "synthetic-firecrawl-admin-session-secret";
  const operator = { cookie: adminSessionCookie(session, secret).split(";")[0], secret };
  const settlement = createFirecrawlSettlement(db);
  const instance = service(policy, { participantUserId: participant.id });
  const noCharge = await instance.submit(workspace, "operator-no-charge", crawlOne);
  await work(instance);
  await assert.rejects(settlement.settle({}, noCharge.id, { used: false }), { code: "denied" });
  assert.deepEqual((await settlement.inspect(operator, noCharge.id))?.source_addresses, [SOURCE]);
  assert.deepEqual(await settlement.settle(operator, noCharge.id, { used: false }), { credits: 0, basis: "operator" });
  await assert.rejects(settlement.settle(operator, noCharge.id, { used: true, credits: 1 }), { code: "conflict" });

  const erased = await instance.submit(workspace, "operator-erased", crawlOne);
  await work(instance);
  await db.execute("UPDATE users SET identity_state='erased' WHERE id=$1", [participant.id]);
  const info = await settlement.inspect(operator, erased.id);
  assert.equal(info?.source_addresses, null);
  assert.equal(info?.source_erased, true);
  await assert.rejects(settlement.settle(operator, erased.id, { used: false }), { code: "cost" });
  assert.deepEqual(await settlement.settle(operator, erased.id, { used: true, credits: 1 }), { credits: 1, basis: "operator" });

  const other = { ...workspace, workspaceId: "synthetic-b" };
  const detached = await service().submit(other, "detached", crawlOne);
  await work(service());
  const detachedTwo = await service().submit(other, "detached-two", crawlOne);
  await work(service());
  const neverStarted = await service().submit(other, "queued-to-delete", crawlOne);
  await db.execute("DELETE FROM neo_workspaces WHERE id=$1", [other.workspaceId]);
  assert.equal(await settlement.inspect(operator, detached.id), undefined);
  assert.equal(await settlement.inspect(operator, detachedTwo.id), undefined);
  assert.equal(await db.queryOne("SELECT id FROM neo_firecrawl_reads WHERE id=$1", [neverStarted.id]), undefined);
  const totals = await db.queryOne("SELECT credits::int,detached_credits::int FROM neo_firecrawl_credit_buckets WHERE workspace_id IS NULL AND month=DATE '0001-01-01'");
  assert.deepEqual(totals, { credits: 2, detached_credits: 2 });
  assert.deepEqual(await settlement.listDetached(operator), [{ provider_id: "fc-def", detached_credits: 2 }]);
  await assert.rejects(settlement.bookDetached(operator, "fc-def", 1), { code: "conflict" });
  await assert.rejects(service({ ...policy, limits: { ...policy.limits, providerCredits: 3 } })
    .submit(workspace, "count-detached", crawlOne), { code: "budget" });
  await settlement.bookDetached(operator, "fc-def", 2);
  assert.deepEqual(await settlement.listDetached(operator), []);
  const logs = await db.query("SELECT before_snapshot,after_snapshot FROM audit_logs WHERE action IN ('firecrawl.read.settled','firecrawl.detached.booked')");
  assert.equal(logs.length, 3);
  assert.doesNotMatch(JSON.stringify(logs), /public\.example|operator-erased|synthetic-b/);
});

function controlledDatabaseClock(t: TestContext, database: AppDatabase, time: () => string) {
  const query = database.queryOne.bind(database);
  return t.mock.method(database, "queryOne", async (sql: string, params?: unknown[]) => {
    if (sql === "SELECT clock_timestamp() AS database_time") return { database_time: time() };
    return query(sql, params);
  });
}

test("bounded refusal body keeps jobs and waives only documented preflight or document-free scrape timeouts", async (t) => {
  const cases = [
    [400, "Bad Request", undefined, undefined, "waived"],
    [401, "Unauthorized: Invalid token", undefined, undefined, "waived"],
    [402, "Payment Required: Insufficient credits", undefined, undefined, "waived"],
    [403, "Unsupported URL", "UNSUPPORTED_SITE", undefined, "waived"],
    [429, "Request rate limit exceeded", undefined, undefined, "waived"],
    [400, "Bad Request", undefined, "job-400", null],
    [402, "Payment Required", undefined, "job-402", null],
    [403, "Forbidden", undefined, "job-403", null],
    [403, "Unclassified", undefined, undefined, null],
    [408, "Request timed out", "SCRAPE_TIMEOUT", undefined, "estimated"],
    [408, "Request timed out", "SCRAPE_TIMEOUT", "job-408", null],
    [502, "Unclear", undefined, "job-502", null],
  ] as const;
  let active = cases[0] as typeof cases[number];
  const calls = await fake(t, (_call, res) => {
    const [status, error, code, jobId] = active;
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ success: false, error, code, jobId }));
  });
  const instance = service({ ...policy, limits: { ...policy.limits, concurrency: 10 } });
  for (const [index, item] of cases.entries()) {
    active = item;
    const job = await instance.submit(workspace, `refusal-${index}`, scrape);
    await work(instance);
    const result = await instance.get(workspace, job.id, scrape);
    assert.equal(result?.providerReference, item[3] ?? null);
    assert.equal(result?.costBasis, item[4]);
    assert.equal(result?.credits, item[4] ? 0 : null);
    assert.equal(result?.state, item[4] ? "failed" : "unknown");
  }
  assert.deepEqual(calls.map(({ method }) => method), Array(cases.length).fill("POST"));
});

test("provider-reported crawl errors or robots exclusions block a complete cache entry", async (t) => {
  let robots = false;
  const calls = await fake(t, ({ method, path }, res) => {
    if (method === "POST") return reply(res, { success: true, id: "synthetic-incomplete" });
    if (path.endsWith("/errors")) return reply(res, {
      errors: robots ? [] : [{ url: `${SOURCE}/could-not-read` }],
      robotsBlocked: robots ? [`${SOURCE}/robot-denial`] : [],
    });
    reply(res, { status: "completed", total: 1, completed: 1, creditsUsed: 1, data: [page()] });
  });
  const instance = service();
  for (const mode of ["failed-page", "robots-denial"]) {
    const run = await instance.submit(workspace, mode, crawlOne);
    assert.equal(run.cacheHit, false);
    await work(instance);
    clock += 300;
    await work(instance);
    const result = await instance.get(workspace, run.id);
    assert.equal(result?.state, "partial");
    assert.equal(result.evidence.length, 1);
    robots = true;
  }
  assert.equal(calls.filter(({ path }) => path.endsWith("/errors")).length, 2);
});

test("numeric text evidence has whole-number boundaries and understands the Unicode minus sign", () => {
  const text = { operation: "extract", url: SOURCE, schemaRevision: "text-v1", fields: { value: "string" } } as const;
  const number = { ...text, fields: { value: "number" } } as const;
  for (const [token, content] of [["200", "1,200.50"], ["12", "12.30"], ["50", "12.50"],
    ["12", "-12"], ["12", "−12"], ["50 units", "12.50 units"], ["lot 12", "lot 12.50"]]) {
    assert.throws(() => readEvidence(text, policy, { ...page(SOURCE, content), json: { value: token } }, instant()), { code: "schema" });
  }
  assert.throws(() => readEvidence(number, policy, { ...page(SOURCE, "cost −12"), json: { value: 12 } }, instant()), { code: "schema" });
  assert.deepEqual(readEvidence(number, policy, { ...page(SOURCE, "cost −12"), json: { value: -12 } }, instant()).data, { value: -12 });
});

async function peerDatabase(t: TestContext) {
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  const peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  t.after(() => peer.close());
  await peer.query("SELECT 1");
  return peer;
}

test("a paid completion can book while another submission holds the provider lock", async (t) => {
  const peer = await peerDatabase(t);
  const calls = await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const reader = service();
  const first = await reader.submit(workspace, "lock-first", scrape);
  const query = peer.queryOne.bind(peer);
  let locked!: () => void;
  let release!: () => void;
  const providerLocked = new Promise<void>((resolve) => { locked = resolve; });
  const mayContinue = new Promise<void>((resolve) => { release = resolve; });
  t.mock.method(peer, "queryOne", async (sql: string, params?: unknown[]) => {
    const value = await query(sql, params);
    if (sql.includes("FROM neo_provider_definitions WHERE id =") && sql.includes("FOR ")) {
      locked();
      await mayContinue;
    }
    return value;
  });
  const second = service(policy, { database: peer }).submit({ ...workspace, taskId: "lock-peer" }, "lock-second", scrape);
  await providerLocked;
  const completed = work(reader);
  let timeout: NodeJS.Timeout | undefined;
  try {
    const worked = await Promise.race([completed, new Promise<undefined>((resolve) => { timeout = setTimeout(() => resolve(undefined), 2500); })]);
    assert.equal(worked?.outbox?.status, "completed");
    assert.equal((await reader.get(workspace, first.id))?.state, "complete");
  } finally {
    clearTimeout(timeout);
    release();
    await Promise.all([second, completed]);
  }
  assert.equal(calls.length, 1);
});

test("a deadlock and a severed PostgreSQL connection retry only the result save", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const peer = await peerDatabase(t);
  const instance = service();
  const job = await instance.submit(workspace, "recover-paid-save", scrape);
  const execute = db.execute.bind(db);
  let attempts = 0;
  t.mock.method(db, "execute", async (sql: string, params?: unknown[]) => {
    if (sql.includes("SET state=$1,reason=$2,used_credits=$3")) {
      attempts++;
      if (attempts === 1) throw Object.assign(new Error("Synthetic deadlock"), { code: "40P01" });
      if (attempts === 2) {
        const backend = (await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid;
        const response = await peer.queryOne("SELECT pg_terminate_backend($1) AS terminated", [backend]);
        assert.equal(response?.terminated, true);
      }
    }
    return execute(sql, params);
  });
  assert.equal((await work(instance)).outbox?.status, "completed");
  assert.equal((await instance.get(workspace, job.id))?.state, "complete");
  assert.equal(attempts, 3);
  assert.deepEqual(calls.map(({ method }) => method), ["POST"]);
});

test("six concurrent lanes preserve every paid Firecrawl result", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const peers = await Promise.all(Array.from({ length: 6 }, () => peerDatabase(t)));
  const settings = { ...policy, limits: { ...policy.limits, concurrency: 10,
    operationCredits: { ...policy.limits.operationCredits, scrape: 200 } } };
  const reads = 72;
  await Promise.all(peers.map(async (peer, index) => {
    const instance = service(settings, { database: peer });
    for (let i = 0; i < reads / peers.length; i++) {
      await instance.submit({ ...workspace, taskId: `lane-${index}-${i}` }, "acquire", scrape);
      await work(instance, peer);
    }
  }));
  const result = await db.queryOne<{ saved: number }>("SELECT count(*)::int AS saved FROM neo_firecrawl_reads WHERE state='complete'");
  const posts = calls.filter(({ method }) => method === "POST").length;
  const lost = posts - (result?.saved ?? 0);
  assert.equal(result?.saved, reads);
  assert.equal(posts, reads);
  assert.equal(lost, 0);
  console.log(`Concurrent Firecrawl: ${reads} reads, ${posts} POSTs, ${lost} lost paid results.`);
});

test("expiry, prune and disabled consumption retry brief storage faults and an early prune is deferred", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const read = service();
  const disabled = await read.submit(workspace, "disabled-retry", scrape);
  const execute = db.execute.bind(db);
  let fault: string | undefined = "SET state=$1,reason=$2,used_credits=$3";
  t.mock.method(db, "execute", async (sql: string, params?: unknown[]) => {
    if (fault && sql.includes(fault)) {
      fault = undefined;
      throw new Error("Synthetic storage interruption.");
    }
    return execute(sql, params);
  });
  const retry = async (instance?: ReturnType<typeof service>) => {
    const attempt = (await work(instance)).outbox;
    assert.equal(attempt?.status, "retry");
    clock = Date.parse(attempt.nextAttemptAt) + 1;
    assert.equal((await work(instance)).outbox?.status, "completed");
  };
  await retry();
  assert.equal((await db.queryOne("SELECT state FROM neo_firecrawl_reads WHERE id=$1", [disabled.id]))?.state, "failed");
  assert.equal(calls.length, 0);

  const expiring = await read.submit(workspace, "expiry-retry", scrape);
  await work(read);
  await execute("UPDATE neo_firecrawl_reads SET expires_at=clock_timestamp()-interval '1 second' WHERE id IN ($1,$2)", [expiring.id, disabled.id]);
  clock += 16 * 60_000;
  await work();
  fault = "SET request_json=NULL, result_json=NULL, cursor=NULL";
  await retry();
  assert.equal((await db.queryOne("SELECT result_json FROM neo_firecrawl_reads WHERE id=$1", [expiring.id]))?.result_json, null);
  clock += 40 * 24 * 60 * 60_000;
  const early = (await work()).outbox;
  assert.equal(early?.commandType, "neo_firecrawl_prune");
  assert.equal(early.status, "pending");
  assert.ok(await db.queryOne("SELECT id FROM neo_firecrawl_reads WHERE id=$1", [expiring.id]));

  await execute("UPDATE neo_firecrawl_reads SET booked_at=clock_timestamp()-interval '31 days' WHERE id IN ($1,$2)", [expiring.id, disabled.id]);
  fault = "DELETE FROM neo_firecrawl_reads WHERE id=$1";
  await retry();
  await work();
  assert.equal(await db.queryOne("SELECT id FROM neo_firecrawl_reads WHERE id=$1", [expiring.id]), undefined);
});

test("month comes from the database after the provider lock, despite an app clock in a different month", async (t) => {
  const fakeClock = controlledDatabaseClock(t, db, () => "2027-02-01T00:00:01.000Z");
  await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  clock = Date.UTC(2027, 0, 31, 23, 59, 0);
  const instance = service({ ...policy, limits: { ...policy.limits, taskCredits: 1 } });
  const job = await instance.submit(workspace, "database-month", scrape);
  const statements = fakeClock.mock.calls.map((call) => String(call.arguments[0]));
  const providerLock = statements.findIndex((statement) => statement.includes("neo_provider_definitions"));
  assert.ok(providerLock >= 0 && statements.indexOf("SELECT clock_timestamp() AS database_time") > providerLock);
  await work(instance);
  assert.equal((await instance.get(workspace, job.id))?.credits, 1);
  assert.equal((await db.queryOne(`SELECT credits::int FROM neo_firecrawl_credit_buckets
    WHERE workspace_id IS NULL AND month=DATE '2027-02-01'`))?.credits, 1);
  await assert.rejects(instance.submit(workspace, "same-db-month", { ...scrape, url: `${SOURCE}/next` }), { code: "budget" });
});

test("blocked pages are free, unpriced routed pages hold and search reserves by blocks of ten", async (t) => {
  let status: number | "routed" = 401;
  const calls = await fake(t, (_call, res) => reply(res, { success: true, data: { ...page(), metadata: {
    ...page().metadata, statusCode: status === "routed" ? 200 : status,
    ...(status === "routed" ? { provider: { id: "third_party", creditsCost: 12 } } : {}),
  } } }));
  const instance = service();
  for (status of [401, 403, 429, "routed"] as const) {
    const job = await instance.submit(workspace, `page-${status}`, scrape);
    await work(instance);
    const result = await instance.get(workspace, job.id, scrape);
    assert.equal(result?.credits, status === "routed" ? null : 0);
    assert.equal(result?.costBasis, status === "routed" ? null : "estimated");
    assert.deepEqual(result?.evidence, []);
  }
  const search = service({ ...policy, limits: { ...policy.limits, results: 11, taskCredits: 2 } });
  await assert.rejects(search.submit({ ...workspace, taskId: "search-price" }, "too-many-search-results",
    { operation: "search", query: "synthetic", limit: 11 }), { code: "budget" });
  assert.equal(calls.length, 4);
});

test("participant and task cache boundaries are independent of workspace, and blocked owners cannot submit", async (t) => {
  const calls = await fake(t, (_call, res) => reply(res, { success: true, data: page() }));
  const participant = await createUser(db, { phoneNumber: "+2348050000641" });
  const other = await createUser(db, { phoneNumber: "+2348050000642" });
  const read = service(policy, { participantUserId: participant.id });
  const original = await read.submit(workspace, "original-participant", scrape);
  await work(read);
  assert.equal((await read.get(workspace, original.id))?.state, "complete");
  assert.equal((await service(policy, { participantUserId: other.id }).submit(workspace, "new-participant", scrape)).cacheHit, false);
  assert.equal((await read.submit({ ...workspace, taskId: "another-task" }, "new-task", scrape)).cacheHit, false);

  await db.execute("UPDATE users SET identity_state='erased' WHERE id=$1", [participant.id]);
  await assert.rejects(read.submit(workspace, "erased-user", scrape), { code: "denied" });
  await db.execute("UPDATE neo_workspaces SET status='archived',archived_at=now() WHERE id=$1", [workspace.workspaceId]);
  try {
    await assert.rejects(service().submit(workspace, "archived-workspace", scrape), { code: "denied" });
  } finally {
    await db.execute("UPDATE neo_workspaces SET status='active',archived_at=NULL WHERE id=$1", [workspace.workspaceId]);
  }
  assert.equal(calls.length, 1);
});

test("erasure stops an in-flight acquisition, user deletion clears source data, and late saves cannot undo recovery", async (t) => {
  const peer = await peerDatabase(t);
  let release!: () => void;
  let started!: () => void;
  let pending: Promise<void>;
  const reset = () => {
    pending = new Promise<void>((resolve) => { release = resolve; });
    return new Promise<void>((resolve) => { started = resolve; });
  };
  const calls = await fake(t, (_call, res) => {
    started();
    void pending.then(() => reply(res, { success: true, data: page() }));
  });
  const participant = await createUser(db, { phoneNumber: "+2348050000643" });
  const reader = service(policy, { participantUserId: participant.id });
  const job = await reader.submit(workspace, "in-flight-erase", scrape);
  const began = reset();
  const run = work(reader);
  await began;
  try {
    await peer.execute("UPDATE users SET identity_state='erased' WHERE id=$1", [participant.id]);
    assert.equal((await peer.queryOne("SELECT state FROM neo_firecrawl_reads WHERE id=$1", [job.id]))?.state, "unknown");
  } finally {
    release();
    await run;
  }
  const erased = await db.queryOne("SELECT participant_user_id,source_addresses,request_json,result_json,used_credits FROM neo_firecrawl_reads WHERE id=$1", [job.id]);
  assert.deepEqual(erased, { participant_user_id: null, source_addresses: null, request_json: null, result_json: null, used_credits: null });

  const another = await createUser(db, { phoneNumber: "+2348050000644" });
  const queued = await service(policy, { participantUserId: another.id }).submit(workspace, "delete-queued-user", scrape);
  await db.execute("DELETE FROM users WHERE id=$1", [another.id]);
  assert.deepEqual(await db.queryOne("SELECT source_addresses,state,used_credits FROM neo_firecrawl_reads WHERE id=$1", [queued.id]),
    { source_addresses: null, state: "failed", used_credits: 0 });
  await work();

  const otherJob = await service().submit(workspace, "late-recovery", scrape);
  const second = reset();
  const late = work(service());
  await second;
  try {
    await peer.execute("UPDATE neo_firecrawl_reads SET state='unknown',reason='timeout' WHERE id=$1", [otherJob.id]);
  } finally {
    release();
    await late;
  }
  assert.deepEqual(await db.queryOne("SELECT state,result_json,used_credits FROM neo_firecrawl_reads WHERE id=$1", [otherJob.id]),
    { state: "unknown", result_json: null, used_credits: null });
  assert.equal(calls.length, 2);
});

test("operator role, row lock, overage confirmation, audit and correction protect booked credits", async (t) => {
  await fake(t, (_call, res) => res.writeHead(502).end(JSON.stringify({ success: false, error: "Synthetic failure" })));
  const user = await createUser(db, { phoneNumber: "+2348050000645", roles: ["super_admin"] });
  const staff = await createUser(db, { phoneNumber: "+2348050000646", roles: ["support_admin"] });
  const secret = "synthetic-firecrawl-operator-confirmation";
  const session = async (phone: string) => {
    const verified = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phone)).token);
    return { cookie: adminSessionCookie(verified, secret).split(";")[0], secret };
  };
  const operator = await session(user.phoneNumber);
  const support = await session(staff.phoneNumber);
  const job = await service().submit(workspace, "correct-settlement", scrape);
  await work(service());
  const settlement = createFirecrawlSettlement(db);
  await assert.rejects(settlement.settle(support, job.id, { used: false }), { code: "denied" });
  await assert.rejects(settlement.list(support), { code: "denied" });
  assert.deepEqual((await settlement.list(operator)).map(({ id }) => id), [job.id]);
  assert.deepEqual((await settlement.inspect(operator, job.id))?.source_addresses, [SOURCE]);
  await assert.rejects(settlement.settle(operator, job.id, { used: true, credits: 4 }), { code: "cost" });

  const peer = await peerDatabase(t);
  let release!: () => void;
  let locked!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { locked = resolve; });
  const blocker = peer.transaction(async (tx) => {
    await tx.queryOne("SELECT id FROM neo_firecrawl_reads WHERE id=$1 FOR UPDATE", [job.id]);
    locked();
    await hold;
  });
  const execute = db.execute.bind(db);
  const query = db.queryOne.bind(db);
  let selecting!: () => void;
  const acquisitionRead = new Promise<void>((resolve) => { selecting = resolve; });
  t.mock.method(db, "queryOne", async (sql: string, params?: unknown[]) => {
    if (sql.includes("state='unknown' AND used_credits IS NULL") && params?.[0] === job.id) selecting();
    return query(sql, params);
  });
  let attempted = false;
  t.mock.method(db, "execute", async (sql: string, params?: unknown[]) => {
    if (sql.includes("SET state=$1,reason=$2,used_credits=$3")) attempted = true;
    return execute(sql, params);
  });
  await ready;
  const booked = settlement.settle(operator, job.id, { used: true, credits: 4, confirmOverageCredits: 4 });
  try {
    await acquisitionRead;
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    assert.equal(attempted, false, "settlement must lock the acquisition before attempting the write");
  } finally {
    release();
    await blocker;
  }
  assert.deepEqual(await booked, { credits: 4, basis: "operator" });
  assert.equal((await settlement.list(operator)).length, 0);
  const providerTotal = async () => (await db.queryOne(`SELECT sum(credits)::int AS credits FROM neo_firecrawl_credit_buckets
    WHERE workspace_id IS NULL AND month<>DATE '0001-01-01'`))?.credits;
  assert.equal(await providerTotal(), 4);
  await assert.rejects(settlement.correct(operator, job.id, { expectedVersion: 0, credits: 3 }), { code: "cost" });
  assert.deepEqual(await settlement.correct(operator, job.id, { expectedVersion: 0, credits: 1 }), { credits: 1, version: 1 });
  await assert.rejects(settlement.correct(operator, job.id, { expectedVersion: 0, credits: 0 }), { code: "conflict" });
  assert.equal(await providerTotal(), 1);
  const logs = await db.query("SELECT action,before_snapshot,after_snapshot FROM audit_logs WHERE entity_id=$1 ORDER BY created_at", [job.id]);
  assert.deepEqual(logs.map(({ action }) => action), ["firecrawl.read.inspected", "firecrawl.read.settled", "firecrawl.read.corrected"]);
  assert.doesNotMatch(JSON.stringify(logs), /public\.example/);
});

test("tiered credit corrections reprice when the line's position decides it and are marked otherwise", async (t) => {
  await fake(t, (_call, res) => res.writeHead(502).end());
  // Earlier reads counted against this account, so start the free allowance empty.
  await db.execute("DELETE FROM neo_cost_volumes");
  await db.execute(`INSERT INTO neo_cost_rates (id,provider,product,operation,market,category,unit,currency,effective_at,tiers,
    monthly_free_units,source_url,verified_on,confidence) VALUES ('correction-extract','firecrawl','firecrawl','extract','global',
    'read','credit','NGN','2026-01-01','[{"from":"0","minorPerUnit":"5"}]',2,'https://pricing.example.test/rates','2026-01-01','verified')`);
  const owner = await createUser(db, { phoneNumber: "+2348050000518", roles: ["super_admin"] });
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, owner.phoneNumber)).token);
  const secret = "synthetic-firecrawl-correction-secret";
  const operator = { cookie: adminSessionCookie(session, secret).split(";")[0], secret };
  const settlement = createFirecrawlSettlement(db);
  const instance = service();
  const settled = async (requestId: string) => {
    const submitted = await instance.submit(workspace, requestId,
      { operation: "extract", url: SOURCE, schemaRevision: "amount-v1", fields: { amount: "number" } });
    await work(instance);
    await settlement.settle(operator, submitted.id, { used: true, credits: 5 });
    return submitted.id;
  };
  const amount = async (id: string) => (await db.queryOne<{ amount: string }>(
    "SELECT amount_minor AS amount FROM neo_current_cost_events WHERE source_operation_id=$1", [id]))!.amount;
  const markers = () => db.query("SELECT source_operation_id AS id FROM neo_cost_metering_gaps WHERE source='firecrawl_correction'");
  const first = await settled("first");
  assert.equal(await amount(first), "15.000000000000000000");
  await settlement.correct(operator, first, { expectedVersion: 0, credits: 4 });
  assert.equal(await amount(first), "10.000000000000000000");
  const second = await settled("second");
  await settled("third");
  // Later usage depends on how much of the allowance the first read took.
  await settlement.correct(operator, first, { expectedVersion: 1, credits: 3 });
  assert.equal(await amount(first), "10.000000000000000000");
  assert.deepEqual(await markers(), [{ id: first }]);
  // Past the allowance every credit has one price, so later usage does not matter.
  await settlement.correct(operator, second, { expectedVersion: 0, credits: 3 });
  assert.equal(await amount(second), "15.000000000000000000");
  assert.deepEqual(await markers(), [{ id: first }]);
});

// Cost rates and limits are immutable, so this stays the last test in the file.
test("an operator release after a provider 502 restores the operating limit", async (t) => {
  let fail = true;
  const calls = await fake(t, (_, res) => {
    if (!fail) return reply(res, { success: true, data: page() });
    res.statusCode = 502;
    res.end("{}");
  });
  const owner = await createUser(db, { phoneNumber: "+2348050000517" });
  const { id: workspaceId } = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Cost release", environment: "test" });
  await db.execute(`INSERT INTO neo_cost_rates (id,provider,product,operation,market,category,unit,currency,effective_at,tiers,
    source_url,verified_on,confidence) VALUES ('release-scrape','firecrawl','firecrawl','scrape','global','read','credit','NGN',
    '2026-01-01','[{"from":"0","minorPerUnit":"60"}]','https://pricing.example.test/rates','2026-01-01','verified')`);
  await db.execute(`INSERT INTO neo_cost_budget_limits (id,workspace_id,environment,period,effective_at,hard_ngn_minor)
    VALUES ($1,$2,'test','month','2026-01-01',100)`, [crypto.randomUUID(), workspaceId]);
  const instance = service();
  const read = async (requestId: string) => {
    const input: ReadRequest = { operation: "scrape", url: SOURCE };
    const submitted = await instance.submit({ ...workspace, workspaceId }, requestId, input);
    await work(instance);
    // An unknown read drops its stored request, so the caller supplies it again.
    return { ...(await instance.get({ ...workspace, workspaceId }, submitted.id, input))!, id: submitted.id };
  };
  const failed = await read("first");
  assert.equal(failed.state, "unknown");
  assert.equal((await read("blocked")).reason, "budget");
  fail = false;
  assert.equal(await releaseOperatingReservation(db, { environment: "test", workspaceId, actorUserId: owner.id,
    sourceOperationId: failed.id, attemptId: "read", category: "read", reason: "provider_confirmed_no_charge" }), true);
  assert.equal((await read("after-release")).state, "complete");
  assert.equal(calls.length, 2);
  assert.deepEqual(await db.queryOne("SELECT state FROM neo_cost_events WHERE source_operation_id=$1", [failed.id]), { state: "pending" });
});
