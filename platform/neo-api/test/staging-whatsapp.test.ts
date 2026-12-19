import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createAppServer } from "../src/entry/dev-server";
import { createOpenApiDocument } from "../src/entry/openapi";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { createFlutterwavePaymentProvider, createPaystackPaymentProvider } from "../src/shared/payments";
import { createPaystackPayoutProvider } from "../src/shared/payout-provider";
import { createKwikLogisticsProviderFromEnv, createSendboxLogisticsProviderFromEnv } from "../src/shared/shipments";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";

const env = {
  APP_ENV: "staging",
  APP_URL: "https://staging.example.test",
  META_APP_SECRET: "synthetic-webhook-secret",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-meta-token",
  META_CREDENTIAL_VERSION: "meta-staging-fixture",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10001",
  META_WHATSAPP_PHONE_NUMBER_ID: "20002",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: ["20001"],
  STAGING_ALLOWED_RECIPIENT_PHONES: ["+2348000000001"],
} as RuntimeEnv;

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
    function signedEnvelope(phoneIds: Array<string | undefined>, status = false) {
      const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{
        id: "10001",
        changes: phoneIds.map((phone) => ({ field: "messages", value: {
          ...(phone === undefined ? {} : { metadata: { phone_number_id: phone } }),
          ...(status
            ? { statuses: [{ id: "wamid.synthetic", recipient_id: "2348000000001", status: "delivered" }] }
            : { messages: [{ id: "wamid.synthetic", from: "2348000000001", type: "text", text: { body: "help" } }] }),
        } })),
      }] });
      const signature = `sha256=${createHmac("sha256", env.META_APP_SECRET!).update(rawBody).digest("hex")}`;
      return { rawBody, signature };
    }
    const testKey = "sk_test_synthetic_fixture";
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
      const originalBusinessRows = await businessRows(db);
      const rejectedMeta = signedEnvelope(["20001"]);
      const metaResponse = await fetch(`${url}/webhooks/whatsapp`, {
        method: "POST", body: rejectedMeta.rawBody, headers: { "x-hub-signature-256": rejectedMeta.signature },
      });
      assert.equal(metaResponse.status, 400, await metaResponse.text());
      assert.deepEqual(await counts(), before);
        for (const [addresses, expected] of [
        [[undefined], 400], [["20002", undefined], 400], [["20002", "20001"], 400], [["20002"], 200],
      ] as const) {
        const status = signedEnvelope([...addresses], true);
        const response = await fetch(`${url}/webhooks/whatsapp`, {
          method: "POST", body: status.rawBody, headers: { "x-hub-signature-256": status.signature },
        });
        assert.equal(response.status, expected, await response.text());
        if (expected === 400) assert.deepEqual(await counts(), before);
      }
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM inbox_events WHERE event_type = 'whatsapp_status' AND domain = 'commerce'"))?.count, 1);
      const afterStatus = await counts();
      assert.deepEqual(await businessRows(db), originalBusinessRows);
      for (const [path, expected] of [
        ["/webhooks/whatsapp/flows", 432], ["/webhooks/paystack", 401],
        ["/webhooks/payout", 401], ["/webhooks/flutterwave", 400],
        ["/webhooks/kwik", 400], ["/webhooks/sendbox", 400],
      ] as const) {
        const response = await fetch(`${url}${path}`, { method: "POST", body: JSON.stringify({ event: "charge.success" }) });
        assert.equal(response.status, expected, path);
        await response.text();
        assert.deepEqual(await counts(), afterStatus, path);
        assert.deepEqual(await businessRows(db), originalBusinessRows, path);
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
      assert.equal(Number(after?.buckets), Number(afterStatus?.buckets) + 1);
      assert.equal(Number(after?.inbox), Number(afterStatus?.inbox) + 1);
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await db.close();
  }
});


test("staging callbacks verify the selected provider before consuming a durable rate limit", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const secret = "synthetic-staging-callback";
    const kwik = createKwikLogisticsProviderFromEnv({
      ...runtime, LOGISTICS_PROVIDER: "kwik", MOCK_LOGISTICS_PROVIDER: false,
      KWIK_API_BASE_URL: "https://kwik.example.test", KWIK_CLIENT_ID: "synthetic-client",
      KWIK_CLIENT_SECRET: "synthetic-secret", KWIK_WEBHOOK_SECRET: secret,
    });
    const sendbox = createSendboxLogisticsProviderFromEnv({
      ...runtime, LOGISTICS_PROVIDER: "sendbox", MOCK_LOGISTICS_PROVIDER: false,
      SENDBOX_API_BASE_URL: "https://sandbox.staging.sendbox.co",
      SENDBOX_API_KEY: "synthetic-sandbox-token", SENDBOX_WEBHOOK_SECRET: secret,
    });
    const paystack = createPaystackPayoutProvider({ secretKey: "sk_test_staging_fixture" });
    const flutterwave = createFlutterwavePaymentProvider({ secretKey: "FLWSECK_TEST-staging-fixture", webhookSecret: secret });
    const now = new Date().toISOString();
    const counts = async () => await db.queryOne<{ buckets: number; inbox: number }>(
      "SELECT (SELECT COUNT(*)::int FROM rate_limit_buckets) buckets, (SELECT COUNT(*)::int FROM inbox_events) inbox",
    );
    for (const fixture of [
      { path: "flutterwave", header: "flutterwave-signature", encoding: "base64", key: secret, algorithm: "sha256",
        providers: { paymentProvider: flutterwave }, payload: { id: "staging-flutterwave", type: "charge.completed",
          data: { id: 876, tx_ref: "staging-fixture", status: "succeeded", amount: 100, currency: "NGN", created_at: now } } },
      { path: "kwik", header: "x-kwik-signature", encoding: "hex", key: secret, algorithm: "sha256",
        providers: { logisticsProvider: kwik }, payload: { id: "staging-kwik", tracking_number: "STAGE-KWIK-1", status: "in_transit" } },
      { path: "sendbox", header: "x-sendbox-signature", encoding: "hex", key: secret, algorithm: "sha256",
        providers: { logisticsProvider: sendbox }, payload: { event_id: "staging-sendbox", tracking_code: "STAGE-SENDBOX-1", status_code: "in_transit" } },
      { path: "payout", header: "x-paystack-signature", encoding: "hex", key: "sk_test_staging_fixture", algorithm: "sha512",
        providers: { payoutProvider: paystack }, payload: { event: "transfer.pending", data: { reference: "staging-payout",
          transfer_code: "TRF_staging_fixture", status: "pending", amount: 10_000, currency: "NGN", updatedAt: now } } },
    ] as const) {
      const server = createAppServer({ db, env: runtime, ...fixture.providers });
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/${fixture.path}`;
        const body = JSON.stringify(fixture.payload);
        const send = (signature: string) => fetch(url, { method: "POST", body, headers: { [fixture.header]: signature } });
        const before = await counts();
        assert.ok(before);
        const originalBusinessRows = await businessRows(db);
        const refused = await send("incorrect");
        assert.equal(refused.status, 401, fixture.path);
        await refused.text();
        assert.deepEqual(await counts(), before);
        assert.deepEqual(await businessRows(db), originalBusinessRows, fixture.path);
        const signature = createHmac(fixture.algorithm, fixture.key).update(body).digest(fixture.encoding);
        const accepted = await send(signature);
        assert.equal(accepted.status, 200, `${fixture.path}: ${await accepted.text()}`);
        assert.deepEqual(await counts(), { buckets: before.buckets + 1, inbox: before.inbox + 1 }, fixture.path);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  } finally {
    await db.close();
  }
});

async function businessRows(db: AppDatabase) {
  return await db.queryOne(`SELECT
    (SELECT jsonb_agg(o ORDER BY id) FROM orders o) orders,
    (SELECT jsonb_agg(p ORDER BY id) FROM payments p) payments,
    (SELECT jsonb_agg(q ORDER BY id) FROM shipment_quotes q) quotes,
    (SELECT jsonb_agg(s ORDER BY id) FROM shipments s) shipments,
    (SELECT jsonb_agg(i ORDER BY id) FROM inventory_ledger i) inventory,
    (SELECT jsonb_agg(p ORDER BY id) FROM payout_transfer_attempts p) payout_attempts,
    (SELECT jsonb_agg(c ORDER BY id) FROM outbox_commands c) outbox`);
}
