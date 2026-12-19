import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createAppServer } from "../src/entry/dev-server";
import { createOpenApiDocument } from "../src/entry/openapi";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { createPaystackPaymentProvider } from "../src/shared/payments";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";

const env = {
  APP_ENV: "staging",
  APP_URL: "https://staging.example.test",
  META_APP_SECRET: "synthetic-webhook-secret",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-meta-token",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10001",
  META_WHATSAPP_PHONE_NUMBER_ID: "20002",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: ["20001"],
  STAGING_ALLOWED_RECIPIENT_PHONES: ["+2348000000001"],
} as RuntimeEnv;

test("staging Meta dispatch refuses unapproved recipients and production senders before fetch", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ messages: [{ id: "wamid.synthetic" }] }));
  const provider = createMetaWhatsAppProviderFromEnv(env);
  await assert.rejects(async () => provider.sendMessage({ messageType: "text", body: "help", toPhoneNumber: "+2348000000002" }), /Staging WhatsApp/);
  await assert.rejects(async () => provider.sendMessage({
    messageType: "text", body: "help", toPhoneNumber: "+2348000000001",
    channelAddress: { businessAccountId: "10001", phoneNumberId: "20001" },
  }), /Staging WhatsApp/);
  assert.equal(fetch.mock.callCount(), 0);
  const result = await provider.sendMessage({ messageType: "text", body: "help", toPhoneNumber: "2348000000001" });
  assert.equal(result.providerMessageId, "wamid.synthetic");
  assert.equal(fetch.mock.callCount(), 1);
});

test("staging checks the whole signed Meta envelope before any callback or inbox write", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const provider = createMetaWhatsAppProviderFromEnv(env);
    const channelRoutes = whatsappRouteDirectoryFromEnv(env);
    let statusCalls = 0;
    function signedEnvelope(phoneIds: string[]) {
      const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{
        id: "10001",
        changes: phoneIds.map((phone) => ({ field: "messages", value: {
          metadata: { phone_number_id: phone },
          messages: [{ id: "wamid.synthetic", from: "2348000000001", type: "text", text: { body: "help" } }],
        } })),
      }] });
      const signature = `sha256=${createHmac("sha256", env.META_APP_SECRET!).update(rawBody).digest("hex")}`;
      return { rawBody, signature };
    }
    async function receive(phoneIds: string[]) {
      return await receiveWhatsAppCallback(db, {
        provider, ...signedEnvelope(phoneIds), channelRoutes, environment: "staging",
        async receiveApplicationStatuses() { statusCalls += 1; return false; },
      });
    }
    for (const phoneIds of [["20001"], ["20002", "20001"]]) {
      await assert.rejects(receive(phoneIds), { message: /receiving number/ });
    }
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inbox_events"))?.count), 0);
    assert.equal(statusCalls, 0);
    assert.equal((await receive(["20002"]))?.duplicate, false);
    assert.equal((await receive(["20002"]))?.duplicate, true);

    const testKey = "sk_test_synthetic_fixture";
    const runtime: RuntimeEnv = {
      ...env,
      DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL,
      AUTH_SESSION_SECRET: "synthetic-auth-secret-for-http-testing",
      META_WHATSAPP_FLOW_PRIVATE_KEY: "synthetic-no-decryption-on-refused-requests",
      PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-http",
      PRODUCTION_FORBIDDEN_HOSTS: ["production.example.test"],
      PRODUCTION_FORBIDDEN_DB_HOSTS: ["production-db.example.test"],
      PRODUCTION_FORBIDDEN_WABA_IDS: ["10001"],
      STAGING_ACKNOWLEDGED_SHARED_WABA_ID: "10001",
      MOCK_WHATSAPP_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
      MOCK_IDENTITY_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, MOCK_NIN_PROVIDER: true,
      PROCESS_ROLE: "web",
    };
    assert.throws(() => createAppServer({ db, env: { ...runtime, PAYSTACK_SECRET_KEY: "sk_live_synthetic_refused" } }), /PAYSTACK_SECRET_KEY/);
    const server = createAppServer({
      db, env: runtime, whatsappProvider: provider, paymentProvider: createPaystackPaymentProvider({ secretKey: testKey }),
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const health = await (await fetch(`${url}/health`)).json() as Record<string, unknown>;
      const schema = createOpenApiDocument(runtime).components.schemas.HealthResponse as {
        required: string[]; properties: Record<string, { type: string }>;
      };
      assert.deepEqual(Object.keys(health).sort(), [...schema.required].sort());
      for (const [key, value] of Object.entries(health)) assert.equal(typeof value, schema.properties[key]?.type, key);
      assert.equal(health.environment, "staging");
      assert.equal(health.certificationEnvironment, "staging-http");
      assert.equal(health.sharedWabaAcknowledged, true);

      const counts = async () => await db.queryOne<{ buckets: string; inbox: string }>(
        "SELECT (SELECT COUNT(*) FROM rate_limit_buckets) AS buckets, (SELECT COUNT(*) FROM inbox_events) AS inbox",
      );
      const before = await counts();
      const rejectedMeta = signedEnvelope(["20001"]);
      const metaResponse = await fetch(`${url}/webhooks/whatsapp`, {
        method: "POST", body: rejectedMeta.rawBody, headers: { "x-hub-signature-256": rejectedMeta.signature },
      });
      assert.equal(metaResponse.status, 400, await metaResponse.text());
      assert.deepEqual(await counts(), before);
      for (const [path, expected] of [
        ["/webhooks/whatsapp/flows", 432], ["/webhooks/paystack", 401],
        ["/webhooks/payout", 401], ["/webhooks/flutterwave", 400],
        ["/webhooks/kwik", 400], ["/webhooks/sendbox", 400],
      ] as const) {
        const response = await fetch(`${url}${path}`, { method: "POST", body: JSON.stringify({ event: "charge.success" }) });
        assert.equal(response.status, expected, path);
        await response.text();
        assert.deepEqual(await counts(), before, path);
      }
      const body = JSON.stringify({ event: "charge.success", data: {
        id: "synthetic-transaction", reference: "synthetic-order", status: "success", amount: 100, currency: "NGN",
        metadata: { orderId: "fixture-order", orderNumber: "FIXTURE-01" },
      } });
      const signature = createHmac("sha512", testKey).update(body).digest("hex");
      const verified = await fetch(`${url}/webhooks/paystack`, {
        method: "POST", body, headers: { "x-paystack-signature": signature },
      });
      assert.equal(verified.status, 200, await verified.text());
      const after = await counts();
      assert.equal(Number(after?.buckets), Number(before?.buckets) + 1);
      assert.equal(Number(after?.inbox), Number(before?.inbox) + 1);
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await db.close();
  }
});
