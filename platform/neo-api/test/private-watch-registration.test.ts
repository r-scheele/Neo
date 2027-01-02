import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { sweepPropertyWatches } from "../../../whatsapp/neo-commerce/src/property-watch-sweep";
import { evaluateHomesListingMatches } from "../src/homes/homes-matching";
import { seedListing } from "./homes-mobile-inspection-trust-fixture";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { getInboxEvent } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { notificationRouteBinding } from "../src/shared/notifications/preferences";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

test("signed mock Karsana watch registers and captures once across replay, with STOP before or after consent", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-08-03T09:50:00Z") });
  const route = defineChannelRoute({
    schemaVersion: "neo-channel-route-v1", routeId: "commerce-primary", channel: "whatsapp", provider: "meta",
    accountId: "12345", addressId: "12346", tenantId: "neo", domain: "commerce", environment: "test",
    eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
    operationalProfile: { displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1",
      featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test" },
  });
  const replies: string[] = [];
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      replies.push(message.body ?? "");
      return { providerMessageId: randomUUID() };
    } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: false, commerceEnabled: true, privateTurnsEnabled: true,
    homesBrowseTenantId: "neo-homes", propertyDeliveryAvailable: async (_, phone) => phone !== "+2348019700033",
  });
  const browser = "+2348019700033";
  async function send(phone: string, body: string, replay = false) {
    t.mock.timers.tick(1000);
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone,
      messageType: "text", body, occurredAt: new Date().toISOString(),
      channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId } });
    const receive = () => receiveWhatsAppCallback(db, {
      provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true,
      channelRoutes: createChannelRouteDirectory(route),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex"),
    });
    replies.length = 0;
    const receipt = await receive();
    await handlers.inbox(await getInboxEvent(db, receipt.event.id));
    if (replay) await handlers.inbox(await getInboxEvent(db, (await receive()).event.id));
    if (phone === browser) {
      // The direct inbox handler has no worker to mark this signed turn complete.
      await db.execute("UPDATE inbox_events SET status='completed', completed_at=$1 WHERE id=$2",
        [new Date().toISOString(), receipt.event.id]);
    }
    return replies.join(" ");
  }
  const registrations = () => db.query("SELECT actor_id, tenant_id FROM homes_search_events WHERE event_type='commerce_watch_registered'");
  const question = "I’m looking for a one-bedroom apartment in Karsana, preferably an estate. My budget is like 3m per year.";
  for (const environment of ["test", "staging"]) {
    const fromPhoneNumber = "+2348019700034";
    const eventId = randomUUID();
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute: { ...route, environment },
        messageType: "text", body: question, rawPayload: {} },
      privateTurnsEnabled: true, homesBrowseTenantId: "neo-homes", provider: mockWhatsAppProvider,
      privateHomesRoute: { ...route, homesTenantId: "neo-homes" },
      stagingCommerceEnv: environment === "staging" ? { APP_ENV: "staging", STAGING_PRIVATE_TURNS_ENABLED: true,
        STAGING_ALLOWED_RECIPIENT_PHONES: [fromPhoneNumber], CLOSED_BETA_PHONE_NUMBERS: [fromPhoneNumber] } as RuntimeEnv : undefined,
      propertyDeliveryAvailable: async () => true,
    });
    assert.match(result.outboundMessage?.body ?? "", /alerts aren’t available/i);
  }
  const owner = "+2348019700031";
  const stopped = "+2348019700032";
  assert.match(await send(browser, question), /alerts aren’t available/i);
  const drafts = () => db.query("SELECT * FROM homes_search_subscriptions ORDER BY id");
  const before = await drafts();
  assert.match(await send(browser, "Nearby areas"), /which nearby area/i);
  for (const text of ["Abuja", "Gwarinpa", "Wuse"]) {
    const clarification = await send(browser, text);
    assert.match(clarification, /area or city/i, text);
    assert.doesNotMatch(clarification, /Abuja|Gwarinpa|Wuse|Karsana/i);
  }
  assert.match(await send(browser, "Try Gwarinpa instead"), /no published rentals.*Gwarinpa.*Karsana/is);
  for (const text of ["Data", "Airtime", "Recharge", "Jobs", "Sorry", "Nevermind", "Bye", "Cool", "Tecno 12"]) {
    assert.match(await send(browser, "Nearby areas"), /which nearby area/i);
    assert.doesNotMatch(await send(browser, text), /area or city|rentals|Karsana|no alerts/i, text);
  }
  await seedListing(db, "+2348019700089", "Wuse 2, Abuja", 300000000,
    { apartmentType: "One-bedroom flat", publishedAt: new Date().toISOString() });
  assert.match(await send(browser, "Nearby areas"), /which nearby area/i);
  await seedListing(db, "+2348019700088", "Central District,Abuja", 260000000,
    { apartmentType: "One-bedroom flat", publishedAt: new Date().toISOString() });
  await seedListing(db, "+2348019700087", "No 5, Gwarinpa, Abuja", 260000000,
    { apartmentType: "One-bedroom flat", publishedAt: new Date().toISOString() });
  await seedListing(db, "+2348019700086", "Wuse, Abuja", 260000000,
    { apartmentType: "One-bedroom flat", publishedAt: new Date().toISOString() });
  for (const text of ["Abuja", "What areas do you have in Abuja?", "Is there anything in Abuja?", "Wuse 2"]) {
    const reply = await send(browser, text);
    assert.match(reply, /Wuse 2, Abuja.*Karsana/is, text);
    assert.doesNotMatch(reply, /No 5|Gwarinpa/i);
  }
  assert.match(await send(browser, "Nearby areas"), /which nearby area/i);
  assert.match(await send(browser, "Central District"), /Central District.*Karsana/is);
  for (const text of ["Is there any area listed in abuja?", "Wuse", "Try Wuse instead", "What about Wuse?", "Is there any area listed in abuja?"]) {
    assert.match(await send(browser, text), /Wuse.*Karsana/is, text);
  }
  assert.doesNotMatch(await send(browser, "What areas do you have in Abuja?"), /Karsana|Wuse/i);
  assert.match(await send(browser, "Nearby areas"), /which nearby area/i);
  assert.match(await send(browser, "What areas do you have in Abuja?"), /Wuse 2/);
  t.mock.timers.tick(15 * 60000);
  assert.doesNotMatch(await send(browser, "Wuse"), /Karsana|Wuse 2/i);
  assert.match(await send(browser, "new 3 bedroom flat in Wuse 2 under 2m"), /Wuse 2.*2,000,000.*nothing was saved/is);
  assert.deepEqual(await drafts(), before);
  assert.deepEqual(await registrations(), []);
  for (const phone of [owner, stopped]) {
    assert.match(await send(phone, question), /Karsana/i);
    assert.match(await send(phone, "Can you please watch out for one and let me know when it’s available?"), /move/i);
    assert.match(await send(phone, "Flexible"), /Allow alerts/i);
  }
  assert.deepEqual(await registrations(), []);
  await send(stopped, "STOP");
  assert.ok(await db.queryOne(`SELECT 1 FROM neo_notification_preferences p JOIN users u ON u.id=p.participant_id
    WHERE u.phone_number=$1 AND p.opted_out`, [stopped]));
  assert.doesNotMatch(await send(stopped, "Allow alerts"), /I’m watching for/i);
  assert.deepEqual(await registrations(), []);
  assert.match(await send(owner, "Allow alerts", true), /watching for/i);
  const user = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1", [owner]);
  assert.ok(user);
  assert.deepEqual(await registrations(), [{ actor_id: user.id, tenant_id: "neo-homes" }]);
  assert.ok(await db.queryOne("SELECT 1 FROM neo_notification_windows WHERE participant_id=$1 AND route_id=$2 AND route_binding=$3",
    [user.id, route.routeId, notificationRouteBinding(route)]));
  const target = { route, homesTenantId: "neo-homes" };
  const captures = () => db.query("SELECT actor_id, source_event_id FROM homes_search_events WHERE event_type='commerce_watch_simulated'");
  const publish = async (phone: string, publishedAt: string) => {
    t.mock.timers.setTime(Date.parse(publishedAt));
    const listing = await seedListing(db, phone, "Karsana, Abuja", 3_000_000_00, { apartmentType: "One-bedroom flat", publishedAt });
    const result = await evaluateHomesListingMatches(db, { tenantId: target.homesTenantId, listingId: listing.id,
      routeId: "homes-primary", channelAddress: { businessAccountId: "homes", phoneNumberId: "homes" },
      sourceEventId: "listing:" + listing.id, traceId: randomUUID(), now: publishedAt });
    assert.deepEqual(result.eligible.map(match => match.listingId), [listing.id]);
    assert.equal(result.queuedAlerts, 0);
    return listing.id;
  };
  const first = await publish("+2348019700041", "2026-08-03T10:06:00.000Z");
  const expected = [{ actor_id: user.id, source_event_id: "property:" + first }];
  replies.length = 0;
  assert.deepEqual(await sweepPropertyWatches(db, target, new Date().toISOString()),
    { people: 1, captures: 1, failed: 0, after: "" });
  assert.deepEqual(await captures(), expected);
  const schema = (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
  const restarted = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
  try {
    const replay = () => sweepPropertyWatches(restarted, target, new Date().toISOString());
    const noCapture = { people: 1, captures: 0, failed: 0, after: "" };
    assert.deepEqual(await replay(), noCapture);
    assert.deepEqual(replies, []);
    await send(owner, "STOP");
    replies.length = 0;
    await publish("+2348019700042", "2026-08-03T10:10:00.000Z");
    assert.deepEqual(await replay(), noCapture);
    assert.deepEqual(await captures(), expected);
    assert.deepEqual(replies, []);
  } finally {
    await restarted.close();
  }
  assert.deepEqual(await db.query("SELECT id FROM homes_match_alerts"), []);
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_attempts"), []);
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_intents"), []);
});
