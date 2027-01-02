import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";

const source = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map((name) => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging",
  STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_SAVED_REQUESTS_ENABLED: "true",
  APP_URL: "https://stage.example.test",
  DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing",
  PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
  PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures",
  PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  STAGING_ALLOWED_RECIPIENT_PHONES: "",
  STAGING_PERSONAL_ITEMS_ENABLED: "true", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348000000011",
  CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
  AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
  PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture",
  CLOSED_BETA_PHONE_NUMBERS: "",
  MOCK_WHATSAPP_PROVIDER: "false",
  META_APP_SECRET: "synthetic-app-secret",
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify-token",
  META_CREDENTIAL_VERSION: "meta-staging-fixture",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-access-token",
  META_WHATSAPP_PHONE_NUMBER_ID: "30001",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
};

test("a search priced in another currency gets one reply that asks for naira, and nothing else happens", async t => {
  const env = readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true" });
  const db = openTestDatabase();
  await runMigrations(db);
  const sent: WhatsAppOutboundMessage[] = [];
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  const server = createAppServer({ db, env, workerEnabled: () => true, whatsappProvider: {
    name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
    sendMessage(message) { sent.push(message); return { providerMessageId: "wamid." + randomUUID() }; },
  } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  // One teardown, in this order: the server and its worker stop before the database goes away.
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await db.close();
  });
  const port = (server.address() as { port: number }).port;
  let n = 0;
  /** Sends one signed message and returns every reply to it, after the queue has gone quiet. */
  async function turn(body: string, phone = "+23481001017" + String(++n).padStart(2, "0")) {
    const before = sent.filter(message => message.toPhoneNumber === phone).length;
    const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: source.META_WHATSAPP_PHONE_NUMBER_ID },
        messages: [{ id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: phone.slice(1), type: "text", text: { body } }] } }] }] });
    const response = await fetch(`http://127.0.0.1:${port}/webhooks/whatsapp`, { method: "POST", body: raw, headers: {
      "content-type": "application/json", "x-hub-signature-256": "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(raw).digest("hex") } });
    const receipt = await response.text();
    assert.equal(response.status, 200, receipt);
    const { inboxEventId } = JSON.parse(receipt) as { inboxEventId: string };
    for (let i = 0; i < 150 && !await db.queryOne("SELECT 1 FROM inbox_events WHERE id=$1 AND status='completed'", [inboxEventId]); i++) await delay(100);
    assert.ok(await db.queryOne("SELECT 1 FROM inbox_events WHERE id=$1 AND status='completed'", [inboxEventId]), body);
    for (let i = 0; i < 30 && sent.filter(message => message.toPhoneNumber === phone).length === before; i++) await delay(100);
    await delay(700);
    return sent.filter(message => message.toPhoneNumber === phone).slice(before).map(message => message.body ?? message.interactive?.body ?? "");
  }
  for (const body of ["Find me a phone under 20k INR", "Find me a laptop under 500 British pounds", "Find me a laptop under $500",
    "I need a generator below 300 dollars", "I’m looking for sneakers at most 40 euros",
    "Find me a laptop between $300 and $500", "Find me a phone for $500 or less", "Find me a phone from 300 to 500 dollars",
    "Find me a fridge for 500 US dollars max",
    "Find me a phone with a maximum price of $500", "Find me a phone under GHS 500", "Find me a phone under CAD 500"]) {
    const replies = await turn(body);
    assert.equal(replies.length, 1, body);
    assert.match(replies[0]!, /^I can only search with a price in naira, so nothing was searched or saved\./, body);
    assert.doesNotMatch(replies[0]!, /₦(?:20,000|500\b|300\b|40\b)|order|alert/i, body);
  }
  for (const table of ["neo_demand_requests", "neo_demand_reviews", "neo_notification_intents", "neo_notification_permissions",
    "buyer_saved_intents", "buyer_notification_consents", "orders"]) {
    assert.deepEqual(await db.query("SELECT 1 FROM " + table), [], table);
  }
  assert.match((await turn("Find me black sneakers under ₦20,000.")).join(), /personal listing|save the request/i);

  // With a saved request waiting for details, the same searches are answered and are not read as those details.
  const phone = "+2348100101799";
  assert.match((await turn("Save request: iPhone 13, used", phone)).join(), /Still needed/);
  const drafts = () => db.query("SELECT state, version, requirements FROM neo_demand_requests");
  const held = await drafts();
  for (const body of ["Find me a laptop between $300 and $500", "Find me a phone for $500 or less", "Find me a phone under 20k INR"]) {
    const replies = await turn(body, phone);
    assert.equal(replies.length, 1, body);
    assert.match(replies[0]!, /^I can only search with a price in naira/, body);
    assert.deepEqual(await drafts(), held, body);
  }
});
