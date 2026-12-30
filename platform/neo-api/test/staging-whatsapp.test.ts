import { stagingCommerceWriteRefusal } from "../src/commerce/staging-writes";
import { closedBetaPolicy, commerceWhatsAppAccessPolicy, homesClosedBetaPolicy, isClosedBetaPhoneAuthorized } from "../src/shared/closed-beta";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";

import { createAppServer } from "../src/entry/dev-server";
import { createOpenApiDocument } from "../src/entry/openapi";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { createFlutterwavePaymentProvider, createPaystackPaymentProvider } from "../src/shared/payments";
import { createPaystackPayoutProvider } from "../src/shared/payout-provider";
import { createKwikLogisticsProviderFromEnv, createSendboxLogisticsProviderFromEnv, mockLogisticsProvider } from "../src/shared/shipments";
import { createMetaWhatsAppProviderFromEnv, createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { createAddress, findUserByPhoneNumber, merchantForOwner } from "../src/commerce/commerce";
import type { ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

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
  const file = { data: Buffer.from("synthetic"), contentType: "text/plain", fileName: "note.txt" };
  await assert.rejects(async () => provider.uploadMedia!({ ...file, toPhoneNumber: "+2348000000002" }), /Staging WhatsApp/);
  await assert.rejects(async () => provider.uploadMedia!(file), /Staging WhatsApp/);
  assert.equal(fetch.mock.callCount(), 1);
});

type StagingReply = { to: string; status: string; error_message: string | null };

/** Sends a signed "hi" from each sender through the real staging server and worker, then returns every reply command and Meta send. */
async function stagingReplies(t: TestContext, options: { senders: string[]; testers: string[]; stagingRecipients: string[]; openBeta: boolean; openAccess?: boolean }) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const originalFetch = globalThis.fetch;
    const metaSends: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target.startsWith("http://127.0.0.1:")) return await originalFetch(input, init);
      metaSends.push(canonicalPhone(String((JSON.parse(String(init?.body ?? "{}")) as { to?: string }).to)));
      return Response.json({ messages: [{ id: `wamid.synthetic-${metaSends.length}` }] });
    });
    const server = createAppServer({
      db,
      env: { ...runtime, PROCESS_ROLE: "all", AUTOMATED_COMMERCE_WRITES_ENABLED: true, CLOSED_BETA_PROVIDER_WRITES_ENABLED: true,
        COMMERCE_OPEN_BETA_ENABLED: options.openBeta, CLOSED_BETA_PHONE_NUMBERS: options.testers, STAGING_ALLOWED_RECIPIENT_PHONES: options.stagingRecipients, STAGING_OPEN_ACCESS_ENABLED: options.openAccess },
      whatsappProvider: createMetaWhatsAppProviderFromEnv({ ...env, STAGING_ALLOWED_RECIPIENT_PHONES: options.stagingRecipients, STAGING_OPEN_ACCESS_ENABLED: options.openAccess }),
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      for (const [index, from] of options.senders.entries()) {
        const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "10001", changes: [{ field: "messages", value: {
          metadata: { phone_number_id: "20002" },
          messages: [{ id: `wamid.staging-hi-${index}`, from: from.slice(1), type: "text", text: { body: "hi" } }],
        } }] }] });
        const response = await fetch(`${url}/webhooks/whatsapp`, {
          method: "POST", body: rawBody, headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", env.META_APP_SECRET!).update(rawBody).digest("hex")}` },
        });
        assert.equal(response.status, 200, await response.text());
      }
      let replies: StagingReply[] = [];
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const pending = await db.queryOne<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM inbox_events WHERE status NOT IN ('completed', 'dead_letter')");
        replies = (await db.query<StagingReply>(
          `SELECT canonical_payload_json::jsonb #>> '{message,toPhoneNumber}' AS "to", status, error_message
             FROM outbox_commands WHERE command_type = 'whatsapp_send' ORDER BY created_at, id`))
          .map((reply) => ({ ...reply, to: canonicalPhone(reply.to) }));
        if (pending?.count === 0 && replies.length > 0 && replies.every((reply) => ["completed", "dead_letter"].includes(reply.status))) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return { replies, metaSends };
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await db.close();
  }
}

function canonicalPhone(phone: string) {
  return phone.replace(/^\+?/, "+");
}

function assertTesterReplied(replies: StagingReply[], metaSends: string[], tester: string) {
  const testerReplies = replies.filter((reply) => reply.to === tester);
  assert.ok(testerReplies.length > 0, "the tester got no reply command");
  assert.deepEqual(testerReplies.map((reply) => reply.status), testerReplies.map(() => "completed"), testerReplies.map((reply) => reply.error_message).join("; "));
  assert.ok(metaSends.length > 0 && metaSends.every((to) => to === tester), `Meta sends went to ${metaSends.length} recipients outside the tester`);
}

test("staging replies to an allowlisted closed-beta tester without certification and ignores other senders", async (t) => {
  const tester = "+2348000000001";
  const stagingOnly = "+2348000000003";
  const { replies, metaSends } = await stagingReplies(t, { senders: [tester, stagingOnly], testers: [tester], stagingRecipients: [tester, stagingOnly], openBeta: false });
  assertTesterReplied(replies, metaSends, tester);
  assert.equal(replies.filter((reply) => reply.to === stagingOnly).length, 0, "a sender outside the tester allowlist gets no reply");
});

test("staging open access answers a sender outside the allowlist but never use a production sender", async (t) => {
  const tester = "+2348000000001";
  const outsider = "+2348000000005";
  const { replies, metaSends } = await stagingReplies(t, { senders: [outsider], testers: [tester], stagingRecipients: [tester], openBeta: true, openAccess: true });
  assert.ok(replies.length > 0, "the outsider got no reply command");
  assert.deepEqual(replies.map((reply) => [reply.to, reply.status]), replies.map(() => [outsider, "completed"]), replies.map((reply) => reply.error_message).join("; "));
  assert.ok(metaSends.length > 0 && metaSends.every((to) => to === outsider));
  const provider = createMetaWhatsAppProviderFromEnv({ ...env, STAGING_OPEN_ACCESS_ENABLED: true });
  await assert.rejects(async () => provider.sendMessage({ messageType: "text", body: "help", toPhoneNumber: outsider,
    channelAddress: { businessAccountId: "10001", phoneNumberId: "20001" } }), /Staging WhatsApp/);
});

test("staging open access lifts every tester-only gate, and only on staging", async () => {
  const outsider = "+447700900123";
  const open: RuntimeEnv = { ...runtime, AUTOMATED_COMMERCE_WRITES_ENABLED: true, CLOSED_BETA_PROVIDER_WRITES_ENABLED: true,
    CLOSED_BETA_PHONE_NUMBERS: ["+2348000000001"], STAGING_OPEN_ACCESS_ENABLED: true };
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    assert.equal(await stagingCommerceWriteRefusal(db, open, outsider), undefined);
    assert.match((await stagingCommerceWriteRefusal(db, { ...open, AUTOMATED_COMMERCE_WRITES_ENABLED: false }, outsider))!, /disabled/);
    assert.match((await stagingCommerceWriteRefusal(db, { ...open, STAGING_OPEN_ACCESS_ENABLED: false }, "+2348000000005"))!, /approved/);
    assert.equal(await isClosedBetaPhoneAuthorized(db, closedBetaPolicy(open), outsider), true);
    assert.equal(await isClosedBetaPhoneAuthorized(db, commerceWhatsAppAccessPolicy(open), outsider), true);
    assert.equal(await isClosedBetaPhoneAuthorized(db, closedBetaPolicy({ ...open, APP_ENV: "production" }), outsider), false);
    const homes = { ...open, HOMES_CLOSED_BETA_ENABLED: true };
    assert.equal(await isClosedBetaPhoneAuthorized(db, homesClosedBetaPolicy(homes), outsider), true);
    assert.equal(await isClosedBetaPhoneAuthorized(db, homesClosedBetaPolicy({ ...homes, APP_ENV: "production" }), outsider), false);
  } finally {
    await db.close();
  }
});

test("staging open beta still refuses any reply outside the staging recipient allowlist", async (t) => {
  const tester = "+2348000000001";
  const outsider = "+2348000000005";
  const { replies, metaSends } = await stagingReplies(t, { senders: [tester, outsider], testers: [tester], stagingRecipients: [tester], openBeta: true });
  assertTesterReplied(replies, metaSends, tester);
  const refused = replies.filter((reply) => reply.to === outsider);
  assert.ok(refused.length > 0, "open beta should accept the outsider inbound and attempt a reply");
  assert.deepEqual(refused.map((reply) => reply.status), refused.map(() => "dead_letter"));
  assert.ok(refused.every((reply) => /Staging WhatsApp dispatch refused/.test(reply.error_message ?? "")), refused.map((reply) => reply.error_message).join("; "));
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
      const messageRows = async () => Number((await db.queryOne<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM inbox_events WHERE event_type <> 'whatsapp_status'",
      ))?.count);
      const beforeMessages = await counts();
      const mixedMessage = signedEnvelope(["20002", "20001"]);
      const mixedResponse = await fetch(`${url}/webhooks/whatsapp`, {
        method: "POST", body: mixedMessage.rawBody, headers: { "x-hub-signature-256": mixedMessage.signature },
      });
      assert.equal(mixedResponse.status, 400, await mixedResponse.text());
      assert.deepEqual(await counts(), beforeMessages, "a message envelope that names a production number writes nothing");
      assert.equal(await messageRows(), 0);
      const accepted = signedEnvelope(["20002"]);
      for (const duplicate of [false, true]) {
        const response = await fetch(`${url}/webhooks/whatsapp`, {
          method: "POST", body: accepted.rawBody, headers: { "x-hub-signature-256": accepted.signature },
        });
        assert.equal(response.status, 200);
        const receipt = await response.json() as { ok: boolean; duplicate?: boolean; inboxEventId?: string };
        assert.equal(receipt.ok, true);
        assert.equal(receipt.duplicate, duplicate, "a Meta retry of the same signed message is deduplicated");
        assert.ok(receipt.inboxEventId);
        assert.equal(await messageRows(), 1, "the signed message and its replay leave exactly one inbox row");
      }
      const afterStatus = await counts();
      assert.deepEqual(await businessRows(db), originalBusinessRows);
      let rejectedSignatures = 0;
      for (const [path, expected] of [
        ["/webhooks/whatsapp/flows", 432], ["/webhooks/paystack", 401],
        ["/webhooks/payout", 401], ["/webhooks/flutterwave", 400],
        ["/webhooks/kwik", 400], ["/webhooks/sendbox", 400],
      ] as const) {
        const response = await fetch(`${url}${path}`, { method: "POST", body: JSON.stringify({ event: "charge.success" }) });
        assert.equal(response.status, expected, path);
        await response.text();
        if (expected === 401 || expected === 432) rejectedSignatures++;
        assert.deepEqual(await counts(), { ...afterStatus, buckets: Number(afterStatus?.buckets) + rejectedSignatures }, path);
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
      assert.equal(Number(after?.buckets), Number(afterStatus?.buckets) + rejectedSignatures);
      assert.equal(Number(after?.inbox), Number(afterStatus?.inbox) + 1);
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await db.close();
  }
});


test("signed staging callbacks reach durable receipt when invalid signatures are throttled", async () => {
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
      const server = createAppServer({ db, env: runtime, ...fixture.providers, workerEnabled: () => false,
        rateLimitNow: () => new Date("2026-12-22T09:00:00.000Z") });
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
        for (let attempt = 1; attempt < 20; attempt++) {
          const invalid = await send("incorrect");
          assert.equal(invalid.status, 401, fixture.path);
          await invalid.text();
        }
        const blocked = await send("incorrect");
        assert.equal(blocked.status, 429, fixture.path);
        assert.equal(blocked.headers.get("retry-after"), "60");
        await blocked.text();
        assert.deepEqual(await counts(), { ...before, buckets: before.buckets + 1 });
        assert.deepEqual(await businessRows(db), originalBusinessRows, fixture.path);
        const signature = createHmac(fixture.algorithm, fixture.key).update(body).digest(fixture.encoding);
        const [accepted, invalidDuringReceipt] = await Promise.all([send(signature), send("incorrect")]);
        assert.equal(accepted.status, 200, `${fixture.path}: ${await accepted.text()}`);
        assert.equal(invalidDuringReceipt.status, 429, fixture.path);
        await invalidDuringReceipt.arrayBuffer();
        assert.deepEqual(await counts(), { buckets: before.buckets + 1, inbox: before.inbox + 1 }, fixture.path);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  } finally {
    await db.close();
  }
});

test("the staging worker refuses a signed WhatsApp checkout confirmation before any order or payment when the write gates are not met", async (t) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const sellerPhone = "+2348011111111";
    const buyerPhone = "+2348000000001";
    const planner = (intent: "seller_registration" | "product_creation" | "buyer_discovery", roleContext: "seller" | "buyer"): ConversationPlanner => ({
      name: "staging-worker-test",
      plan: () => ({ intent, roleContext, confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "staging worker test" }),
    });
    const ingest = async (event: Record<string, unknown>, conversationPlanner?: ConversationPlanner) => {
      const rawBody = JSON.stringify({ providerMessageId: event.eventId, messageType: "text", ...event });
      return await ingestWhatsAppWebhook(db, {
        rawBody, signature: createMockWhatsAppSignature(rawBody), conversationPlanner,
        metaCatalogId: "staging-catalog", addressFlowId: "staging-address-flow", identityHashSecret: "staging-worker-replay-key",
        logisticsProvider: mockLogisticsProvider,
      });
    };
    await ingest({ eventId: "staging-seller-1", fromPhoneNumber: sellerPhone, body: "I want to start selling" }, planner("seller_registration", "seller"));
    await ingest({ eventId: "staging-product-1", fromPhoneNumber: sellerPhone, body: "Add product: Lagos glow wig ₦18,500, 5 pieces available" }, planner("product_creation", "seller"));
    const review = await ingest({ eventId: "staging-product-2", fromPhoneNumber: sellerPhone, body: "publish" });
    const publish = ((review.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ id: string; title: string }> } } | undefined)?.interactive?.buttons ?? [])
      .find((button) => button.title === "Confirm publish");
    assert.ok(publish);
    const published = await ingest({ eventId: "staging-product-3", fromPhoneNumber: sellerPhone, body: publish.id });
    assert.ok(published.variant);
    const seller = await findUserByPhoneNumber(db, sellerPhone);
    const merchant = seller ? await merchantForOwner(db, seller.id) : undefined;
    assert.ok(seller && merchant);
    const pickup = await createAddress(db, { userId: seller.id, recipientName: "Lagos Glow Wigs", phoneNumber: sellerPhone, line1: "2 Seller Lane", city: "Ikeja", state: "Lagos" });
    await db.execute("UPDATE merchants SET pickup_address_id = $1 WHERE id = $2", [pickup.id, merchant.id]);
    const now = new Date().toISOString();
    await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at)
      VALUES ($1, 'staging-catalog', $2, 'staging-fingerprint', 'synced', $3, $3, $3)`, [published.variant.id, published.variant.sku, now]);
    const buyer = planner("buyer_discovery", "buyer");
    await ingest({ eventId: "staging-buyer-1", fromPhoneNumber: buyerPhone, body: "Show me affordable wigs" }, buyer);
    const cart = await ingest({ eventId: "staging-buyer-cart", fromPhoneNumber: buyerPhone, messageType: "order", body: "catalog order",
      catalogOrder: { catalogId: "staging-catalog", items: [{ retailerId: published.variant.sku, quantity: 1 }] } }, buyer);
    const addressFlowToken = (cart.outboundMessage?.rawPayload as { interactive?: { flowToken?: string } } | undefined)?.interactive?.flowToken;
    assert.ok(addressFlowToken);
    const staged = await ingest({ eventId: "staging-buyer-address", fromPhoneNumber: buyerPhone, messageType: "interactive", body: "flow completed",
      flowResponse: { flow_type: "address", flow_token: addressFlowToken, recipient_name: "Ada Buyer", line1: "4 Buyer Street", city: "Yaba", state: "Lagos" } }, buyer);
    assert.equal(staged.session.state, "buyer_order_confirmation_pending", staged.outboundMessage?.body ?? "");
    const action = await db.queryOne<{ id: string; payload_digest: string }>("SELECT id, payload_digest FROM pending_actions WHERE status = 'awaiting_confirmation' AND action_type = 'place_order'");
    assert.ok(action);
    await db.execute("UPDATE chat_sessions SET conversation_identity = $1 WHERE id = $2", [`whatsapp:commerce-primary:${buyerPhone}`, staged.session.id]);

    const originalFetch = globalThis.fetch;
    const externalCalls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target.startsWith("http://127.0.0.1:")) return await originalFetch(input, init);
      externalCalls.push(new URL(target).hostname);
      return Response.json({ messages: [{ id: `wamid.synthetic-${externalCalls.length}` }] });
    });
    const server = createAppServer({
      db,
      env: { ...runtime, PROCESS_ROLE: "all", AUTOMATED_COMMERCE_WRITES_ENABLED: true, CLOSED_BETA_PROVIDER_WRITES_ENABLED: false, STAGING_ALLOWED_RECIPIENT_PHONES: [buyerPhone] },
      whatsappProvider: createMetaWhatsAppProviderFromEnv({ ...env, STAGING_ALLOWED_RECIPIENT_PHONES: [buyerPhone] }),
      paymentProvider: createPaystackPaymentProvider({ secretKey: "sk_test_synthetic_fixture" }),
      conversationPlanner: buyer,
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const writes = async () => await db.queryOne(`SELECT
        (SELECT COUNT(*)::int FROM orders) AS orders, (SELECT COUNT(*)::int FROM payments) AS payments,
        (SELECT COUNT(*)::int FROM inventory_ledger WHERE type = 'order_reserved') AS reservations,
        (SELECT COUNT(*)::int FROM outbox_commands WHERE command_type LIKE 'payment_%') AS payment_commands,
        (SELECT status FROM pending_actions WHERE id = $1) AS action_status`, [action.id]);
      const before = await writes();
      assert.deepEqual(before, { orders: 0, payments: 0, reservations: 0, payment_commands: 0, action_status: "awaiting_confirmation" });
      const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "10001", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "20002" },
        messages: [{ id: "wamid.staging-confirm", from: buyerPhone.slice(1), type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: `confirm_order:${action.id}:${action.payload_digest}`, title: "Pay Now" } } }],
      } }] }] });
      const response = await fetch(`${url}/webhooks/whatsapp`, {
        method: "POST", body: rawBody, headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", env.META_APP_SECRET!).update(rawBody).digest("hex")}` },
      });
      assert.equal(response.status, 200);
      const receipt = await response.json() as { duplicate?: boolean; inboxEventId?: string };
      assert.equal(receipt.duplicate, false);
      assert.ok(receipt.inboxEventId);
      let processed: { status: string; error_message: string | null } | undefined;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        processed = await db.queryOne<{ status: string; error_message: string | null }>(
          "SELECT status, error_message FROM inbox_events WHERE id = $1", [receipt.inboxEventId]);
        if (processed && ["completed", "dead_letter"].includes(processed.status)) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(processed?.status, "completed", processed?.error_message ?? "the worker did not process the signed confirmation");
      const session = await db.queryOne<{ state: string }>("SELECT state FROM chat_sessions WHERE id = $1", [staged.session.id]);
      assert.equal(session?.state, "buyer_commerce_writes_paused");
      const reply = await db.queryOne<{ body: string }>(
        "SELECT body FROM message_events WHERE chat_session_id = $1 AND direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1", [staged.session.id]);
      assert.match(reply?.body ?? "", /Staging checkout writes are disabled/);
      assert.deepEqual(await writes(), before);
      assert.deepEqual(externalCalls, [], "no provider network call leaves the test");
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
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
