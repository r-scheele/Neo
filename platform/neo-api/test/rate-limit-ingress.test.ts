import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants, createCipheriv, createDecipheriv, createHmac, generateKeyPairSync, publicEncrypt, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { IncomingMessage, request } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { createObservability, type StructuredLogEvent } from "../src/shared/observability";
import { createPaystackPaymentProvider } from "../src/shared/payments";
import { proxyRanges, resolveClientIp } from "../src/shared/rate-limit";
import { createMetaWhatsAppProvider, createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { createWebhookBodyReader } from "../src/shared/webhook-body";

const fixedTime = "2026-12-22T09:00:00.000Z";
const env: RuntimeEnv = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1", PROCESS_ROLE: "web",
  AUTH_SESSION_SECRET: "synthetic-rate-limit-test-session-key",
  MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
  MOCK_WHATSAPP_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, RUN_LIVE_INTEGRATION_TESTS: false,
  TRUSTED_PROXY_CIDRS: "127.0.0.1/32,10.24.0.0/24",
};

function incoming(peer: string, ...fields: string[]): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  Object.defineProperty(req.socket, "remoteAddress", { value: peer });
  req.rawHeaders = fields.flatMap((field) => ["X-Forwarded-For", field]);
  req.headersDistinct = fields.length ? { "x-forwarded-for": fields } : {};
  req.headers = fields.length ? { "x-forwarded-for": fields.join(", ") } : {};
  return req;
}

test("CIDRs peel the trusted suffix and ignore caller-supplied addresses", () => {
  const ranges = proxyRanges("10.24.0.0/24,2001:db8:a::/64,::ffff:127.0.0.1/128");
  const cases = [
    ["::ffff:127.0.0.1", ["invalid, 192.0.2.10, 10.24.0.12"], "192.0.2.10"],
    ["10.24.0.3", ["192.0.2.1, 198.51.100.9, 2001:db8:a::2"], "198.51.100.9"],
    ["198.51.100.9", ["192.0.2.1"], "198.51.100.9"],
    ["10.24.0.3", [], "10.24.0.3"],
    ["10.24.0.3", ["192.0.2.1", "198.51.100.9"], "10.24.0.3"],
    ["10.24.0.3", ["192.0.2.1, invalid, 10.24.0.7"], "10.24.0.3"],
    ["10.24.0.3", ["192.0.2.1,"], "10.24.0.3"],
    ["10.24.0.3", ["10.24.0.1"], "10.24.0.3"],
    ["10.24.0.3", ["2001:0db8:0:0::9"], "2001:db8::9"],
    ["10.24.0.3", ["::ffff:198.51.100.9"], "198.51.100.9"],
  ] as const;
  for (const [peer, fields, expected] of cases) {
    assert.equal(resolveClientIp(incoming(peer, ...fields), ranges), expected, JSON.stringify({ peer, fields }));
  }
  assert.equal(resolveClientIp(incoming("10.24.0.3", "192.0.2.1")), "10.24.0.3");
  assert.throws(() => proxyRanges("10.24.0.0/24,invalid"));
  assert.throws(() => proxyRanges("0.0.0.0/0"));
  assert.throws(() => proxyRanges("::/0"));
});

async function listen(server: ReturnType<typeof createAppServer>): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: ReturnType<typeof createAppServer>): Promise<void> {
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
}

function whatsappCallback(id: string) {
  const raw = JSON.stringify({ eventId: id, providerMessageId: id, fromPhoneNumber: "+2348000000042", messageType: "text", body: "Synthetic fixture" });
  return { raw, signature: createMockWhatsAppSignature(raw) };
}

async function post(origin: string, path: string, raw: string, headers: Record<string, string>) {
  const response = await fetch(origin + path, {
    method: "POST", body: raw, headers, signal: AbortSignal.timeout(4000),
  });
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
}

async function exhaustInvalid(origin: string, path: string, body: string, header: string, before: number) {
  for (let attempt = 0; attempt < 20; attempt++) {
    assert.equal((await post(origin, path, body, { [header]: "invalid" })).status, before, path);
  }
  const denied = await post(origin, path, body, { [header]: "invalid" });
  assert.equal(denied.status, 429, path);
  assert.equal(denied.retryAfter, "60", path);
}

test("WhatsApp, Flow and Paystack accept valid callbacks alongside same-address invalid signatures", async () => {
  const db = openTestDatabase();
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const metaSecret = "synthetic-flow-signature-key";
  const paystackSecret = "sk_test_synthetic_rate_limit";
  const server = createAppServer({
    db, rateLimitNow: () => new Date(fixedTime),
    env: { ...env, META_APP_SECRET: metaSecret, META_WHATSAPP_FLOW_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString() },
    paymentProvider: createPaystackPaymentProvider({ secretKey: paystackSecret }),
    observability: createObservability({ enabled: false }),
  });
  try {
    await runMigrations(db);
    const origin = await listen(server);
    const whatsapp = whatsappCallback("synthetic-wa-receipt");
    await exhaustInvalid(origin, "/webhooks/whatsapp", whatsapp.raw, "x-neo-whatsapp-signature", 401);
    const wa = await Promise.all([
      post(origin, "/webhooks/whatsapp", whatsapp.raw, { "x-neo-whatsapp-signature": whatsapp.signature }),
      post(origin, "/webhooks/whatsapp", whatsapp.raw, { "x-neo-whatsapp-signature": "invalid" }),
    ]);
    assert.deepEqual(wa.map(({ status }) => status), [200, 429]);

    const paystack = JSON.stringify({ event: "charge.success", data: {
      id: 91001, reference: "synthetic-pstack", status: "success", amount: 1000, currency: "NGN", paid_at: fixedTime,
      metadata: { orderId: "synthetic-order", orderNumber: "SYNTHETIC-1" },
    } });
    await exhaustInvalid(origin, "/webhooks/paystack", paystack, "x-paystack-signature", 401);
    const pay = await Promise.all([
      post(origin, "/webhooks/paystack", paystack, { "x-paystack-signature": createHmac("sha512", paystackSecret).update(paystack).digest("hex") }),
      post(origin, "/webhooks/paystack", paystack, { "x-paystack-signature": "invalid" }),
    ]);
    assert.deepEqual(pay.map(({ status }) => status), [200, 429]);

    const aes = randomBytes(16);
    const vector = randomBytes(16);
    const cipher = createCipheriv("aes-128-gcm", aes, vector);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify({ version: "3.0", action: "ping" })), cipher.final(), cipher.getAuthTag()]);
    const flow = JSON.stringify({
      encrypted_aes_key: publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aes).toString("base64"),
      encrypted_flow_data: encrypted.toString("base64"), initial_vector: vector.toString("base64"),
    });
    await exhaustInvalid(origin, "/webhooks/whatsapp/flows", flow, "x-hub-signature-256", 432);
    const [answered, refused] = await Promise.all([
      post(origin, "/webhooks/whatsapp/flows", flow, { "x-hub-signature-256": `sha256=${createHmac("sha256", metaSecret).update(flow).digest("hex")}` }),
      post(origin, "/webhooks/whatsapp/flows", flow, { "x-hub-signature-256": "invalid" }),
    ]);
    assert.equal(answered.status, 200);
    assert.equal(refused.status, 429);
    const ciphertext = Buffer.from(answered.body, "base64");
    const decipher = createDecipheriv("aes-128-gcm", aes, Buffer.from(vector.map((byte) => byte ^ 0xff)));
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
    assert.deepEqual(JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]).toString()), { data: { status: "active" } });

    assert.deepEqual(await db.query("SELECT provider FROM inbox_events ORDER BY provider"), [{ provider: "mock" }, { provider: "paystack" }]);
    const keys = await db.query<{ bucket_key: string }>("SELECT bucket_key FROM rate_limit_buckets");
    assert.equal(keys.length, 3);
    assert.ok(keys.every(({ bucket_key }) => /^invalid-webhook-signature:[0-9a-f]{64}:\/webhooks\//.test(bucket_key)));
  } finally {
    await close(server);
    await db.close();
  }
});

test("slow callback reads leave room for other clients and release their slots", async () => {
  const db = openTestDatabase();
  const server = createAppServer({ db, env, observability: createObservability({ enabled: false }) });
  const pending: ReturnType<typeof request>[] = [];
  try {
    await runMigrations(db);
    const origin = await listen(server);
    const path = "/webhooks/whatsapp";
    const slowClient = "192.0.2.34";
    const slow = Array.from({ length: 16 }, () => {
      const req = request(origin + path, { method: "POST", headers: { "Content-Length": "100", "X-Forwarded-For": slowClient } });
      pending.push(req);
      req.write("{");
      const answer = once(req, "response", { signal: AbortSignal.timeout(9000) });
      void answer.catch(() => undefined);
      return answer;
    });
    await delay(100);
    const callback = whatsappCallback("synthetic-wa-during-slow-reads");
    assert.equal((await post(origin, path, callback.raw, { "x-forwarded-for": slowClient, "x-neo-whatsapp-signature": callback.signature })).status, 503);
    assert.equal((await post(origin, path, callback.raw, { "x-forwarded-for": "192.0.2.35", "x-neo-whatsapp-signature": callback.signature })).status, 200);
    for (const [response] of await Promise.all(slow)) {
      assert.equal(response.statusCode, 408);
      response.resume();
    }
    assert.equal((await post(origin, path, callback.raw, { "x-forwarded-for": slowClient, "x-neo-whatsapp-signature": callback.signature })).status, 200);
    const oversized = request(origin + "/webhooks/paystack", { method: "POST", headers: { "Content-Length": "524289" } });
    const rejected = once(oversized, "response");
    oversized.flushHeaders();
    const [response] = await rejected;
    assert.equal(response.statusCode, 413);
    response.resume();
    oversized.destroy();
  } finally {
    for (const req of pending) req.destroy();
    await close(server);
    await db.close();
  }
});

test("deployed unresolved proxy accepts twenty signed callbacks alongside four slow bodies", async () => {
  const db = openTestDatabase();
  const server = createAppServer({ db, env: { ...env, APP_ENV: "production", TRUSTED_PROXY_CIDRS: undefined },
    observability: createObservability({ enabled: false }) });
  const pending: ReturnType<typeof request>[] = [];
  try {
    await runMigrations(db);
    const origin = await listen(server);
    const path = "/webhooks/whatsapp";
    async function startSlowReads(count: number) {
      let seen = 0;
      const ready = new Promise<void>((resolve) => {
        const opened = () => {
          if (++seen !== count) return;
          server.off("request", opened);
          resolve();
        };
        server.on("request", opened);
      });
      for (let index = 0; index < count; index++) {
        const slow = request(origin + path, { method: "POST", headers: { "Content-Length": "100" } });
        pending.push(slow);
        slow.on("error", () => undefined);
        slow.write("{");
      }
      await ready;
    }
    await startSlowReads(4);
    const receipts = await Promise.all(Array.from({ length: 20 }, (_, index) => {
      const callback = whatsappCallback(`synthetic-wa-burst-${index}`);
      return post(origin, path, callback.raw, { "x-neo-whatsapp-signature": callback.signature });
    }));
    assert.ok(receipts.every(({ status }) => status === 200), JSON.stringify(receipts.map(({ status }) => status)));
    await startSlowReads(12);
    const next = whatsappCallback("synthetic-wa-after-sixteen-slow");
    assert.equal((await post(origin, path, next.raw, { "x-neo-whatsapp-signature": next.signature })).status, 200);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM inbox_events"))?.count, 21);
  } finally {
    for (const req of pending) req.destroy();
    await close(server);
    await db.close();
  }
});

test("callback buffer budget is released on success, timeout, disconnect and oversize", async () => {
  const reader = createWebhookBodyReader(120, 8);
  const body = (address?: string, maxBytes = 8) => {
    const req = incoming("127.0.0.1");
    const result = reader(req, address, maxBytes);
    void result.catch(() => undefined);
    return { req, result };
  };
  for (const finish of ["success", "timeout", "disconnect", "oversize"]) {
    const first = body();
    first.req.push(Buffer.from("12345678"));
    await tick();
    const overBudget = body();
    const denied = assert.rejects(overBudget.result, { status: 503 });
    overBudget.req.push(Buffer.from("x"));
    overBudget.req.push(null);
    await denied;
    if (finish === "success") {
      first.req.push(null);
      assert.equal(await first.result, "12345678");
    } else {
      const failed = assert.rejects(first.result, { status: finish === "oversize" ? 413 : 408 });
      if (finish === "disconnect") first.req.destroy();
      if (finish === "oversize") first.req.push(Buffer.from("x"));
      if (finish === "timeout") {
        const completed = await Promise.race([failed.then(() => true), delay(1000, false, { ref: false })]);
        assert.ok(completed, "the timed body should release its bytes within the configured deadline");
      } else {
        await failed;
      }
    }
    const next = body();
    next.req.push(Buffer.from("abcdefgh"));
    next.req.push(null);
    assert.equal(await next.result, "abcdefgh", finish);
  }
});

test("callback process cap rejects an additional unresolved read and releases completed reads", async () => {
  const reader = createWebhookBodyReader(2500);
  const requests = Array.from({ length: 128 }, () => incoming("127.0.0.1"));
  const reads = requests.map((req) => reader(req, undefined, 512));
  try {
    const extra = incoming("127.0.0.1");
    const overflow = reader(extra, undefined, 512);
    extra.push(null);
    await assert.rejects(overflow, { status: 503 });
  } finally {
    for (const req of requests) req.push(null);
    await Promise.all(reads);
  }
  const req = incoming("127.0.0.1");
  const next = reader(req, undefined, 512);
  req.push(null);
  assert.equal(await next, "");
});

test("signed malformed or unknown WhatsApp events return 400, changed replay 409, and receipt outage 503", async () => {
  const db = openTestDatabase();
  const appSecret = "synthetic-meta-callback-errors";
  const provider = createMetaWhatsAppProvider({ appSecret, accessToken: "synthetic-offline-token", phoneNumberId: "synthetic-meta-phone" });
  const server = createAppServer({ db, whatsappProvider: provider,
    env: { ...env, WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
      routeId: "synthetic-commerce-route", businessAccountId: "synthetic-meta-account", phoneNumberId: "synthetic-meta-phone",
      tenantId: "neo", domain: "commerce", environment: "test", eventContractVersion: "neo-commerce-provider-events-v1",
      turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true, displayPhoneNumber: "+2348000000079",
      credentialProfileId: "synthetic-credentials", credentialVersion: "synthetic-1",
      featureProfileId: "synthetic-features", templateProfileId: "synthetic-templates",
      flowProfileId: "synthetic-flows", evidenceProfileId: "synthetic-evidence",
    }]) }, observability: createObservability({ enabled: false }) });
  try {
    await runMigrations(db);
    const origin = await listen(server);
    const send = (body: string) => post(origin, "/webhooks/whatsapp", body, {
      "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(body).digest("hex")}`,
    });
    const envelope = (phone: string, message?: string) => JSON.stringify({ object: "whatsapp_business_account",
      entry: [{ id: "synthetic-meta-account", changes: [{ field: "messages", value: {
        messaging_product: "whatsapp", metadata: { phone_number_id: phone },
        ...(message ? { messages: [{ from: "2348000000042", id: "wamid.synthetic-replay", timestamp: "1797930000",
          type: "text", text: { body: message } }] } : {}),
      } }] }],
    });
    assert.equal((await send("{")).status, 400);
    assert.equal((await send(envelope("synthetic-unknown-phone"))).status, 400);
    const original = envelope("synthetic-meta-phone", "Synthetic original");
    const first = await send(original);
    assert.equal(first.status, 200, first.body);
    assert.equal(JSON.parse((await send(original)).body).duplicate, true);
    assert.equal((await send(envelope("synthetic-meta-phone", "Synthetic changed"))).status, 409);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM inbox_events"))?.count, 1);
    await db.execute("ALTER TABLE inbox_events RENAME TO synthetic_receipts_unavailable");
    assert.equal((await send(original)).status, 503);
  } finally {
    await close(server);
    await db.close();
  }
});

test("a locked invalid counter leaves database capacity for a signed receipt", async () => {
  const db = openTestDatabase();
  const server = createAppServer({ db, env, observability: createObservability({ enabled: false }) });
  try {
    await runMigrations(db);
    const origin = await listen(server);
    const path = "/webhooks/whatsapp";
    const callback = whatsappCallback("synthetic-wa-during-locked-bucket");
    const invalid = () => post(origin, path, callback.raw, { "x-neo-whatsapp-signature": "invalid" });
    assert.equal((await invalid()).status, 401);
    let waiting: ReturnType<typeof invalid> | undefined;
    await db.transaction(async (tx) => {
      await tx.query("SELECT bucket_key FROM rate_limit_buckets FOR UPDATE");
      waiting = invalid();
      void waiting.catch(() => undefined);
      const deadline = performance.now() + 2000;
      for (;;) {
        await tx.query("SELECT pg_stat_clear_snapshot()");
        const state = await tx.queryOne<{ waiting: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'INSERT INTO rate_limit_buckets%') AS waiting",
        );
        if (state?.waiting) break;
        assert.ok(performance.now() < deadline, "invalid counter should wait for the held row lock");
        await delay(10);
      }
      const flood = Promise.allSettled(Array.from({ length: 12 }, invalid));
      const receipt = await post(origin, path, callback.raw, { "x-neo-whatsapp-signature": callback.signature }).catch(() => undefined);
      assert.equal(receipt?.status, 200, "a valid callback needs a connection while the invalid bucket is locked");
      assert.ok((await flood).every((item) => item.status === "fulfilled" && item.value.status === 401),
        "the extra invalid callbacks should fail without waiting for the locked connection");
    });
    assert.equal((await waiting)?.status, 401);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM inbox_events"))?.count, 1);
    await db.execute("ALTER TABLE rate_limit_buckets RENAME TO synthetic_unavailable_buckets");
    assert.equal((await invalid()).status, 401);
    assert.equal((await post(origin, path, callback.raw, { "x-neo-whatsapp-signature": callback.signature })).status, 200);
    await db.execute("ALTER TABLE inbox_events RENAME TO synthetic_unavailable_receipts");
    assert.equal((await post(origin, path, callback.raw, { "x-neo-whatsapp-signature": callback.signature })).status, 503);
  } finally {
    await close(server);
    await db.close();
  }
});

test("two web processes share a fixed-clock address limit behind a trusted proxy", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: true });
  const logs: StructuredLogEvent[] = [];
  const children: ReturnType<typeof spawn>[] = [];
  try {
    await runMigrations(db);
    const script = `
      import { createAppServer } from './src/entry/dev-server.ts';
      import { openDatabase } from './src/shared/db.ts';
      import { createObservability } from './src/shared/observability.ts';
      const db = openDatabase(process.env.NEO_TEST_POSTGRES_URL, { schema: process.env.NEO_0089_SCHEMA });
      let now = new Date("${fixedTime}");
      const server = createAppServer({ db, env: ${JSON.stringify(env)}, rateLimitNow: () => now,
        observability: createObservability({ write: (line) => process.send(JSON.parse(line)) }) });
      server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
      process.on('message', (message) => {
        if (message === 'advance') { now = new Date(now.getTime() + 60_000); process.send({ advanced: true }); }
        if (message === 'close') server.close(async () => { await db.close(); process.disconnect(); });
      });
    `;
    const ports = await Promise.all(Array.from({ length: 2 }, async () => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env: { ...process.env, NEO_TEST_POSTGRES_URL: testPostgresDatabaseUrl(), NEO_0089_SCHEMA: schema },
        stdio: ["ignore", "ignore", "inherit", "ipc"] });
      children.push(child);
      const [started] = await once(child, "message", { signal: AbortSignal.timeout(8000) });
      child.on("message", (event) => logs.push(event as StructuredLogEvent));
      return started.port as number;
    }));
    const send = async (port: number, address: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/seller/claim`, {
        method: "POST", body: "phoneNumber=invalid", headers: { "x-forwarded-for": address, "content-type": "application/x-www-form-urlencoded" },
      });
      await response.text();
      return { status: response.status, retryAfter: response.headers.get("retry-after") };
    };
    const requests = await Promise.all(Array.from({ length: 11 }, (_, index) =>
      send(ports[index % 2]!, `198.51.100.${index + 1}, 192.0.2.100, 10.24.0.11`)));
    assert.equal(requests.filter(({ status }) => status === 429).length, 1);
    assert.equal(requests.find(({ status }) => status === 429)?.retryAfter, "60");
    assert.notEqual((await send(ports[1]!, "192.0.2.101, 10.24.0.11")).status, 429);
    const [child] = children;
    const advanced = once(child!, "message", { signal: AbortSignal.timeout(4000) });
    child!.send("advance");
    assert.deepEqual((await advanced)[0], { advanced: true });
    assert.notEqual((await send(ports[0]!, "192.0.2.100, 10.24.0.11")).status, 429);
    const rows = await db.query<{ request_count: number; bucket_key: string }>("SELECT request_count, bucket_key FROM rate_limit_buckets");
    assert.equal(rows.length, 2);
    assert.ok(rows.every(({ request_count, bucket_key }) => request_count === 1 && /^auth:[a-f0-9]{64}:POST:\/seller\/claim$/.test(bucket_key)));
    assert.doesNotMatch(JSON.stringify({ rows, logs }), /192\.0\.2\.|198\.51\.100\.|127\.0\.0\.1/);
  } finally {
    await Promise.all(children.map(async (child) => {
      if (!child.connected) return;
      const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
      child.send("close");
      try { await exited; } finally { if (child.exitCode === null) child.kill(); }
    }));
    await db.close();
  }
});
