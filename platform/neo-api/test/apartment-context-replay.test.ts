import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";
import { offlineHomeReading } from "../../../whatsapp/neo-commerce/src/offline-home-reading";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { channelRoutesById } from "../src/shared/platform/channel-routing";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { certifyPropertyRoute } from "./property-certification-fixture";

// Reproduce the wrong suggestion deterministically. No captured customer or model data.
// A home someone asks for is always read. What they say later gets the mistaken plan, unless the test reads it as news about that home.
const planner = (news: () => boolean): typeof mockConversationPlanner => ({
  ...mockConversationPlanner,
  plan: ({ body, openItems }) => {
    const words = offlineHomeReading(body ?? "", openItems);
    const reading = words?.purpose === "start_home" ? words : news() && openItems?.length ? words ?? { purpose: "resume_home" as const } : undefined;
    return {
      ...(reading ? { intent: "unknown", roleContext: "unknown", requiredTools: [], ...reading } : { intent: "seller_customers", roleContext: "seller", requiredTools: ["list_seller_customers"] }),
      confidence: 0.99, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG",
      reason: reading ? "Simulated reading" : "Simulated mistaken customer lookup",
    };
  },
});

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

async function replay(t: TestContext) {
  const connection = openTestDatabase();
  let close = async () => {};
  t.after(async () => { await close(); await connection.close(); });
  await runMigrations(connection);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T10:00:00Z") });
  const env = readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true",
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ routeId: "commerce-primary", tenantId: "neo",
      homesTenantId: "neo-homes", catalogue: "local", accountId: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      addressId: source.META_WHATSAPP_PHONE_NUMBER_ID }),
  });
  const route = channelRoutesById(whatsappRouteDirectoryFromEnv(env)).get("commerce-primary");
  assert.ok(route);
  await certifyPropertyRoute(connection, env, route, "meta", new Date().toISOString());
  const sent: WhatsAppOutboundMessage[] = [], state = { news: false };
  const { prepareMessageSend, verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  const server = createAppServer({ db: connection, env, conversationPlanner: planner(() => state.news), whatsappProvider: {
    name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
    sendMessage(message) {
      sent.push(message);
      return { providerMessageId: "wamid." + randomUUID() };
    },
  } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  close = () => new Promise<void>(resolve => server.close(() => resolve()));
  return {
    db: connection, state,
    async send(phone: string, input: string | { id: string; title: string }) {
      t.mock.timers.tick(1000);
      const payload = typeof input === "string" ? { type: "text", text: { body: input } }
        : { type: "interactive", interactive: { type: "button_reply", button_reply: input } };
      const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
        changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: source.META_WHATSAPP_PHONE_NUMBER_ID },
          messages: [{ id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: phone.slice(1), ...payload }] } }] }] });
      const before = sent.length;
      const signature = "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex");
      const response = await fetch("http://127.0.0.1:" + port + "/webhooks/whatsapp", {
        method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body,
      });
      const receipt = await response.text();
      assert.equal(response.status, 200, receipt);
      const { inboxEventId } = JSON.parse(receipt) as { inboxEventId: string };
      const completed = () => connection.queryOne("SELECT id FROM inbox_events WHERE id=$1 AND status='completed'", [inboxEventId]);
      for (let i = 0; i < 150 && (sent.length === before || !await completed()); i++) await delay(100);
      assert.ok(await completed(), "signed event did not complete");
      const reply = sent[before];
      assert.equal(reply?.toPhoneNumber, phone, String(input));
      assert.equal(sent.length, before + 1);
      // Serialize and validate the captured Meta payload without invoking the send closure.
      await prepareMessageSend!(reply);
      return { text: reply?.body ?? reply?.interactive?.body ?? "", controls: reply?.interactive };
    },
  };
}

for (const incident of ["A", "B"]) {
  test(incident + " keeps a saved rental in focus despite a mistaken merchant plan", async t => {
    const { db, send, state } = await replay(t);
    const phone = "+2348100101201";
    const turn = async (input: Parameters<typeof send>[1]) => {
      const reply = await send(phone, input);
      const trace = await db.queryOne("SELECT primary_intent, required_tools_json FROM conversation_decisions ORDER BY created_at DESC LIMIT 1");
      t.diagnostic(incident + " decision " + JSON.stringify(trace));
      t.diagnostic(incident + " " + (typeof input === "string" ? input : input.title) + " → " + reply.text);
      return reply;
    };
    const search = () => db.query("SELECT id, participant_id, area_label, apartment_type, preferences, max_rent_minor_units, max_rent_period, notification_consent, status FROM homes_search_subscriptions");
    const first = await turn("I’m looking for a one-bedroom apartment in Karsana, preferably an estate. My budget is like 3m per year.");
    assert.match(first.text, /Karsana.*3,000,000.*estate/is);
    const saved = await search();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.notification_consent, false);
    assert.equal(saved[0]?.status, "draft");
    if (incident === "A") {
      t.mock.timers.tick(52 * 60_000);
      for (const words of ["Can you check?", "Which customer pleaden"]) {
        assert.doesNotMatch((await turn(words)).text, /open that customer|shop.owner|merchant|buyer chat/i);
      }
      state.news = true;
      const check = await turn("Can you check?");
      assert.match(check.text, /Karsana/i);
      assert.match(check.text, /no published|couldn.t verify|no matching|no .*available/i);
    } else {
      const activity = await turn("My activity");
      assert.ok(activity.controls?.type === "button");
      const details = activity.controls.buttons.find(button => button.title === "Home search details");
      assert.ok(details);
      assert.match((await turn(details)).text, /Karsana.*3,000,000/is);
      t.mock.timers.tick(60_000);
      assert.doesNotMatch((await turn("Please create an alert for this")).text, /open that customer|shop.owner|merchant|buyer chat/i);
      state.news = true;
      const alert = await turn("Please create an alert for this");
      assert.doesNotMatch(alert.text, /open that customer|shop.owner|merchant|buyer chat/i);
      assert.match(alert.text, /Karsana/i);
      assert.match(alert.text, /unavailable|can.t .*alert|cannot .*alert/i);
      assert.match(alert.text, /check|updates/i);
      assert.match((await turn("Any updates on the apartment?")).text, /Karsana.*3,000,000/is);
    }
    assert.deepEqual(await search(), saved);
    assert.deepEqual(await db.query("SELECT id FROM merchants"), []);
    assert.deepEqual(await db.query(`SELECT id FROM conversation_decisions
      WHERE primary_intent='seller_customers' OR required_tools_json ~ 'list_seller_customers|get_seller_customer'`), []);
    assert.deepEqual(await db.query("SELECT id FROM chat_sessions WHERE role_context='seller' OR current_intent='seller_customers'"), []);
    assert.deepEqual(await db.query("SELECT id FROM neo_notification_intents"), []);
    assert.deepEqual(await db.query("SELECT participant_id FROM neo_notification_permissions WHERE granted"), []);
  });
}

test("a delayed status question is about the home when the planner says so, and no word rule brings it back", async t => {
  const { db, send, state } = await replay(t);
  const phone = "+2348100101202";
  await send(phone, "I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.");
  const selected = () => db.queryOne<{ id: string | null }>(
    "SELECT metadata_json::jsonb #>> '{commerceState,focus,reference,id}' AS id FROM chat_sessions WHERE phone_number=$1", [phone]);
  const search = await db.queryOne<{ id: string }>("SELECT id FROM homes_search_subscriptions");
  assert.ok(search?.id);
  assert.equal((await selected())?.id, search.id);
  t.mock.timers.tick(65 * 60_000);
  state.news = true;
  const update = await send(phone, "Anything new yet?");
  state.news = false;
  assert.match(update.text, /Karsana.*3,000,000/is);
  await send(phone, "Remind me in two hours to call my mum");
  assert.equal((await selected())?.id, null);
  assert.doesNotMatch((await send(phone, "Anything new yet?")).text, /Karsana/i);
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_intents"), []);
});

for (const boundary of ["purchases", "expiry"]) {
  test("repeating a status question cannot restore rental focus after " + boundary, async t => {
    const { send } = await replay(t);
    const phone = "+2348100101203";
    await send(phone, "I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.");
    if (boundary === "purchases") await send(phone, "My purchases");
    else t.mock.timers.tick(25 * 60 * 60_000);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.doesNotMatch((await send(phone, "Anything new yet?")).text, /Karsana/i);
    }
  });
}

test("the worker may save a search after the original message arrives", async t => {
  const { db, send, state } = await replay(t);
  const phone = "+2348100101204";
  await send(phone, "I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.");
  // Simulate a worker starting one second after receipt, without changing the saved version.
  await db.execute("UPDATE inbox_events SET created_at=$1 WHERE event_type='whatsapp_message'", [new Date(Date.now() - 1000).toISOString()]);
  state.news = true;
  assert.match((await send(phone, "Anything new yet?")).text, /Karsana/i);
  assert.match((await send(phone, "Did you save my apartment search?")).text, /Karsana.*Alerts are off/i);
  assert.match((await send(phone, "Please create an alert for this")).text, /Karsana/i);
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_intents"), []);
});
