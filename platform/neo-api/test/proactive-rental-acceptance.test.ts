import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { channelRoutesById } from "../src/shared/platform/channel-routing";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { sweepPropertyWatches } from "../../../whatsapp/neo-commerce/src/property-watch-sweep";
import { publicHomesApartmentReference } from "../src/homes/homes-listings";
import { evaluateHomesListingMatches } from "../src/homes/homes-matching";
import { certifyPropertyRoute } from "./property-certification-fixture";
import { seedListing } from "./homes-mobile-inspection-trust-fixture";
import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

const phone = "+2348000000961";

test("signed Karsana watch sends one mock match after consent across worker restart", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T09:50:00Z") });
  const url = testPostgresDatabaseUrl();
  const schema = "neo_test_" + randomUUID().replaceAll("-", "");
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  let shutdown = async () => {};
  t.after(async () => { await shutdown(); await db.close(); });
  await runMigrations(db);

  const secret = randomUUID();
  const env: RuntimeEnv = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1", DATABASE_URL: url, AUTH_SESSION_SECRET: randomUUID(), PROCESS_ROLE: "all",
    META_APP_SECRET: secret, META_WHATSAPP_PHONE_NUMBER_ID: "30001", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
    NEO_NOTIFICATION_DISPATCH_ENABLED: true, NEO_WHATSAPP_ACCOUNT_TIMEZONE: "Africa/Lagos",
    MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
    MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, RUN_LIVE_INTEGRATION_TESTS: false,
  };
  const route = channelRoutesById(whatsappRouteDirectoryFromEnv(env)).get("commerce-primary");
  assert.ok(route);
  await certifyPropertyRoute(db, env, route, "mock", new Date().toISOString());
  const parser = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "fixture", phoneNumberId: "30001" });
  const sent: WhatsAppOutboundMessage[] = [];
  const provider: WhatsAppProvider = {
    name: "mock", verifyWebhookSignature: parser.verifyWebhookSignature,
    parseInboundWebhook: parser.parseInboundWebhook, parseInboundWebhookBatch: parser.parseInboundWebhookBatch,
    sendMessage(message) {
      assert.equal(message.toPhoneNumber, phone);
      sent.push(message);
      return { providerMessageId: "wamid." + randomUUID() };
    },
  };
  async function listen(pool: typeof db) {
    const server = createAppServer({ db: pool, env, whatsappProvider: provider, savedRequestsEnabled: true,
      privateTurnsEnabled: true, homesBrowseTenantId: "neo-homes", propertyDeliveryQualification: {
        routeId: "commerce-primary", homesTenantId: "neo-homes", freeServiceMessage: async (_, input) => input.phone === phone,
      } });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const stop = () => new Promise<void>(resolve => server.close(() => resolve()));
    const cleanup = shutdown;
    shutdown = async () => { if (server.listening) await stop(); await cleanup(); };
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}/webhooks/whatsapp`;
  }
  let endpoint = await listen(db);
  let timestamp = Math.floor(Date.now() / 1000) - 20;
  let replay = async () => {};
  function tap(title: string) {
    const prompt = sent.at(-1)?.interactive;
    assert.ok(prompt?.type === "button", title);
    const button = prompt.buttons.find(choice => choice.title === title);
    assert.ok(button, title);
    return send({ id: button.id, title });
  }
  async function send(input: string | { id: string; title: string }) {
    t.mock.timers.tick(1000);
    const message = typeof input === "string" ? { type: "text", text: { body: input } }
      : { type: "interactive", interactive: { type: "button_reply", button_reply: input } };
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "40001", changes: [{
      field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "30001" },
        messages: [{ id: "wamid." + randomUUID(), timestamp: String(++timestamp), from: phone.slice(1), ...message }] },
    }] }] });
    const start = sent.length;
    const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    const post = () => fetch(endpoint, { method: "POST", body,
      headers: { "Content-Type": "application/json", "x-hub-signature-256": signature } });
    const response = await post();
    assert.equal(response.status, 200);
    const { inboxEventId } = await response.json() as { inboxEventId: string };
    replay = async () => {
      const repeated = await post();
      assert.equal(repeated.status, 200);
      assert.equal((await repeated.json() as { inboxEventId: string }).inboxEventId, inboxEventId);
    };
    for (let i = 0; i < 200; i++) {
      if (sent.length > start && await db.queryOne("SELECT 1 FROM inbox_events WHERE id=$1 AND status='completed'", [inboxEventId])) break;
      if (i === 199) assert.fail("No completed reply for " + input);
      await delay(50);
    }
    const reply = sent[start];
    const text = reply.body ?? reply.interactive?.body ?? "";
    t.diagnostic(text);
    return text;
  }

  const registrations = () => db.query("SELECT actor_id FROM homes_search_events WHERE event_type='commerce_watch_registered'");
  assert.match(await send("I’m looking for a one-bedroom apartment in Karsana, preferably an estate. My budget is like 3m per year."), /Karsana/i);
  assert.match(await tap("Nearby areas"), /area or city/i);
  assert.match(await send("Is there any area listed in abuja?"), /Karsana/i);
  const interest = "Okay, do you have my interest registered? And you message me when it becomes available";
  assert.match(await send(interest), /draft.*Karsana.*3,000,000.*alerts.*off.*move in/is);
  assert.match(await tap("Flexible"), /Allow alerts/i);
  assert.deepEqual(await registrations(), []);
  assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE notification_consent OR status='active'"), []);
  assert.deepEqual(await db.query("SELECT participant_id FROM neo_notification_permissions WHERE scope_key='apartment_match_alerts' AND granted"), []);
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_intents"), []);
  assert.match(await tap("Allow alerts"), /watching for/i);
  await replay();
  const customer = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1", [phone]);
  assert.ok(customer);
  assert.deepEqual(await registrations(), [{ actor_id: customer.id }]);
  assert.equal(sent.length, 6);

  t.mock.timers.setTime(Date.parse("2026-08-03T10:06:00Z"));
  const listing = await seedListing(db, "+2348019700041", "Karsana, Abuja", 3_000_000_00, { apartmentType: "One-bedroom flat" });
  const result = await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: listing.id,
    routeId: "homes-primary", channelAddress: { businessAccountId: "homes", phoneNumberId: "homes" },
    sourceEventId: "listing:" + listing.id, traceId: randomUUID(), now: new Date().toISOString() });
  assert.deepEqual(result.eligible.map(match => match.listingId), [listing.id]);
  assert.equal(result.queuedAlerts, 0);
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 200 && sent.length === 6; i++) await delay(50);
  assert.equal(sent.length, 7, "Expected one proactive rental alert");
  const alert = sent[6].body ?? sent[6].interactive?.body ?? "";
  t.diagnostic(alert);
  assert.match(alert, /home matching.*Any updates on the apartment/i);
  assert.doesNotMatch(alert, /Karsana|2348019700041|9\.0765|7\.3986/);
  for (let i = 0; i < 200; i++) {
    if (await db.queryOne("SELECT id FROM neo_notification_attempts WHERE state='accepted'")) break;
    if (i === 199) assert.fail("Alert was not recorded as accepted");
    await delay(50);
  }
  await shutdown();
  const fresh = openDatabase(url, { schema, dropSchemaOnClose: false });
  shutdown = () => fresh.close();
  t.mock.timers.tick(60_000);
  endpoint = await listen(fresh);
  await replay();
  const pass = await sweepPropertyWatches(fresh, { route, homesTenantId: "neo-homes", deliver: true }, new Date().toISOString());
  assert.equal(pass.captures, 0);
  assert.equal(pass.failed, 0);
  assert.equal(pass.people, 1);
  timestamp = Math.floor(Date.now() / 1000) - 1;
  const details = await send("Any updates on the apartment?");
  assert.ok(details.includes(publicHomesApartmentReference(listing.id)));
  assert.match(details, /One-bedroom flat, Karsana, Abuja · ₦3,000,000 annual/i);
  assert.doesNotMatch(details, /2348019700041|9\.0765|7\.3986/);
  assert.equal(sent.length, 8);
  assert.deepEqual(await fresh.query("SELECT participant_id, purpose FROM neo_notification_intents"),
    [{ participant_id: customer.id, purpose: "apartment_match_alerts" }]);
  assert.deepEqual(await fresh.query("SELECT state, mode FROM neo_notification_attempts"),
    [{ state: "accepted", mode: "in_session" }]);
});
