import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";

import { declineHomesMatch, evaluateHomesListingMatches, stageHomesInterest, withdrawHomesInterest } from "../src/homes/homes-matching";
import { recordDispatch } from "../src/homes/homes-native-media";
import { homesPropertyDetail, requestHomesOperation, requestHomesSelfVisit } from "../src/homes/homes-renter-journey";
import { homesMediaPreview } from "../../../whatsapp/neo-homes/src/homes-native-media";
import { propertyWatch } from "../../../whatsapp/neo-commerce/src/property-watch";
import { sweepPropertyWatches } from "../../../whatsapp/neo-commerce/src/property-watch-sweep";
import { simulatedWatchRegistration } from "../../../whatsapp/neo-commerce/src/property-watch-worker";
import { createUser } from "../src/commerce/commerce";
import { loadProviderPricing } from "../src/shared/costs/pricing-import";
import { revokeProviderCertification } from "../src/shared/provider-certification";
import { composePropertyDelivery, stagingPropertyQualification, type PropertyDeliveryQualification } from "../src/entry/property-delivery";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { dispatchNotification } from "../src/shared/notifications/dispatch";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";
import {
  notificationRouteBinding, recordNotificationIngress, setNotificationPurposeConsent,
} from "../src/shared/notifications/preferences";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import type { UploadStorage } from "../src/shared/uploads";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import {
  addHomesListingMedia, createOrResumeHomesListingDraft, publishHomesListing, setHomesListingLocation,
  reportHomesListing, stageHomesListingPublication, updateHomesListingDetails, replaceHomesListingFee, type HomesListing, type HomesListingFee,
} from "../src/homes/homes-listings";
import { certifyPropertyRoute, propertyCertificationTarget } from "./property-certification-fixture";
import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";
import { homeReading } from "./support/home-reading";

const jpeg = readFileSync(new URL("../assets/lab/sample-room.jpg", import.meta.url));
const storage: UploadStorage = { async get() { return jpeg; }, async put() {}, async remove() {} };
async function seedListing(db: AppDatabase, phone: string, area: string, latitude: number, longitude: number, details: Partial<Pick<HomesListing, "apartmentType" | "rentMinorUnits" | "rentPeriod" | "rentPeriodsDueUpfront">> = {}, fees: Pick<HomesListingFee, "label" | "amountMinorUnits" | "cadence" | "dueTiming" | "refundable" | "periodsDueUpfront">[] = [], tenantId = "neo-homes") {
  const created = await createOrResumeHomesListingDraft(db, { tenantId, actorId: phone, phoneNumber: phone, conversationIdentity: `homes-primary:${phone}`, sourceRouteId: "homes-primary", sourceEventId: `listing:${phone}`, traceId: `trace:listing:${phone}`, now: "2026-08-03T10:00:00.000Z" });
  const scope = { tenantId, actorId: phone, ownerParticipantId: created.participant.id, listingId: created.listing.id, conversationIdentity: `homes-primary:${phone}` };
  let listing = await setHomesListingLocation(db, { ...scope, expectedVersion: 1, latitude, longitude, source: "whatsapp_shared_location", sourceEventId: `location:${phone}`, traceId: `trace:location:${phone}`, now: "2026-08-03T10:01:00.000Z" });
  listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, apartmentType: "Two-bedroom flat", rentMinorUnits: 3_500_000_00, rentPeriod: "annual", rentPeriodsDueUpfront: 1, ...details, feesConfirmed: fees.length === 0, availabilityDate: "2026-09-01", areaLabel: area, sourceEventId: `details:${phone}`, traceId: `trace:details:${phone}`, now: "2026-08-03T10:02:00.000Z" });
  for (const fee of fees) listing = await replaceHomesListingFee(db, { ...scope, expectedVersion: listing.version, ...fee, sourceEventId: `fee:${phone}:${fee.label}`, traceId: `fee:${phone}`, now: "2026-08-03T10:02:10.000Z" });
  if (fees.length) listing = await updateHomesListingDetails(db, { ...scope, expectedVersion: listing.version, feesConfirmed: true, sourceEventId: `fees-complete:${phone}`, traceId: `fees-complete:${phone}`, now: "2026-08-03T10:02:20.000Z" });
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "interior", provider: "meta", providerMediaId: `inside:${phone}`, providerMessageId: `inside:${phone}`, sourceEventId: `inside:${phone}`, traceId: `trace:inside:${phone}`, file: { contentType: "image/jpeg", fileName: "inside.jpg", data: jpeg }, now: "2026-08-03T10:03:00.000Z" })).listing;
  listing = (await addHomesListingMedia(db, storage, { ...scope, expectedVersion: listing.version, classification: "exterior", provider: "meta", providerMediaId: `outside:${phone}`, providerMessageId: `outside:${phone}`, sourceEventId: `outside:${phone}`, traceId: `trace:outside:${phone}`, file: { contentType: "image/jpeg", fileName: "outside.jpg", data: jpeg }, now: "2026-08-03T10:04:00.000Z" })).listing;
  listing = await confirmFixtureRentalCosts(db, scope, "2026-08-03T10:04:30.000Z");
  if (!listing.rentalCosts) return listing;
  const review = await stageHomesListingPublication(db, { ...scope, expectedVersion: listing.version, sourceEventId: `review:${phone}`, traceId: `trace:review:${phone}`, expiresAt: "2026-08-03T10:30:00.000Z", now: "2026-08-03T10:05:00.000Z" });
  return await publishHomesListing(db, { ...scope, token: review.token, confirmationEventId: `publish:${phone}`, traceId: `trace:publish:${phone}`, now: "2026-08-03T10:06:00.000Z" });
}

const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-primary", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: { displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1",
    featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test" },
});
const target = { route, homesTenantId: "neo-homes" };
const asked = "2026-08-03T11:00:00.000Z";
const now = "2026-08-04T09:00:00.000Z";

/** Registers `count` watching people with an open window, then publishes one home that fits them all. */
async function withWatchers(count: number,
  check: (db: AppDatabase, people: { userId: string; phone: string }[], reopen: () => AppDatabase) => Promise<void>,
  { firstOnOlderAccount = false, empty = false, registeredAt = asked, question = "I’m looking for a one-bedroom apartment in Karsana. My budget is like 3m per year." } = {}) {
  const db = openTestDatabase();
  const others: AppDatabase[] = [];
  try {
    await runMigrations(db);
    const people: { userId: string; phone: string }[] = [];
    for (let i = 0; i < count; i += 1) {
      const phone = "+23481005997" + String(i).padStart(2, "0");
      people.push({ userId: (await createUser(db, { phoneNumber: phone, roles: ["buyer"] })).id, phone });
    }
    people.sort((a, b) => a.userId < b.userId ? -1 : 1);
    for (const [i, { userId, phone }] of people.entries()) {
      const registeredOn = firstOnOlderAccount && i === 0 ? { ...route, accountId: "older-business" } : route;
      const register = simulatedWatchRegistration({ ...target, route: registeredOn, userId });
      for (const [step, text] of [question,
        "Notify me", "Flexible", "Allow alerts"].entries()) {
        // Allow alerts is honoured only for a stored inbound message from a verified sender.
        const eventId = `sweep-${i}-${step}`;
        const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message",
          providerEventId: route.routeId + ":" + eventId, conversationKey: route.routeId + ":" + phone, now: registeredAt,
          payload: { eventId, fromPhoneNumber: phone, channelRoute: { ...route }, body: text, messageType: "text" } });
        const context = canonicalEntryFromVerifiedRoute(route, phone, event.id)!;
        await db.transaction((tx) => propertyWatch(tx, { tenantId: "neo", routeId: route.routeId,
          homesBrowseTenantId: "neo-homes", userId, context, now: registeredAt, text, ...homeReading(text), deliveryAvailable: true,
          eventId, registerWatch: register }));
      }
      await db.execute(
        "INSERT INTO neo_notification_windows(participant_id,route_id,route_binding,last_inbound_at) VALUES ($1,$2,$3,$4)",
        [userId, route.routeId, notificationRouteBinding(route), registeredAt]);
    }
    assert.equal((await db.query("SELECT id FROM homes_search_events WHERE event_type='commerce_watch_registered'")).length, count);
    if (!empty) await seedListing(db, "+2348100599799", "Karsana, Abuja", 9.1, 7.3,
      { apartmentType: "One-bedroom flat", rentMinorUnits: 300000000 });
    const schema = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!.schema;
    await check(db, people, () => {
      const next = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
      others.push(next);
      return next;
    });
  } finally {
    for (const other of others) await other.close();
    await db.close();
  }
}

const captured = async (db: AppDatabase) => (await db.query<{ actor: string }>(
  "SELECT actor_id AS actor FROM homes_search_events WHERE event_type='commerce_watch_simulated' ORDER BY actor_id")).map((row) => row.actor);
const nothingSendable = async (db: AppDatabase) => {
  assert.deepEqual(await db.query("SELECT id FROM homes_match_alerts"), []);
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_intents"), []);
};

test("a blocked or failing person does not starve the people after them", () => withWatchers(3, async (db, people) => {
  const [blocked, failing, later] = people;
  await db.execute("DELETE FROM neo_notification_windows WHERE participant_id=$1", [blocked!.userId]);
  const query = (sql: string, params?: unknown[]) => {
    if (sql.includes("commerce_watch_refreshed") && params?.[0] === failing!.userId) throw new Error("synthetic failure");
    return db.query(sql, params);
  };
  const broken = new Proxy(db, { get(real, key) {
    const value = key === "query" ? query : Reflect.get(real, key);
    return typeof value === "function" ? value.bind(real) : value;
  } });
  let after = "";
  const rounds = [];
  for (let call = 0; call < 4; call += 1) {
    const page = await sweepPropertyWatches(broken, target, now, { after, limit: 1 });
    rounds.push([page.people, page.captures, page.failed]);
    after = page.after;
  }
  assert.equal(after, "", "the round finishes");
  assert.deepEqual(rounds, [[1, 0, 0], [1, 0, 1], [1, 1, 0], [0, 0, 0]]);
  assert.deepEqual(await captured(db), [later!.userId]);
  assert.equal((await sweepPropertyWatches(db, target, now)).captures, 1, "the failed person is tried again");
  await nothingSendable(db);
}));

test("concurrent and restarted sweeps capture each person once", () => withWatchers(2, async (db, people, reopen) => {
  const [one, two] = await Promise.all([sweepPropertyWatches(db, target, now), sweepPropertyWatches(reopen(), target, now)]);
  assert.equal(one.captures + two.captures, 2);
  assert.equal((await sweepPropertyWatches(reopen(), target, now)).captures, 0);
  assert.deepEqual(await captured(db), people.map((person) => person.userId));
  await nothingSendable(db);
}));

test("another route, tenant or environment sweeps nobody", () => withWatchers(1, async (db) => {
  for (const other of [
    { ...target, route: { ...route, routeId: "commerce-other" } },
    { ...target, homesTenantId: "other-homes" },
  ]) assert.equal((await sweepPropertyWatches(db, other, now)).people, 0);
  // A live or disabled route is refused without reading a single registration.
  const unread = new Proxy(db, { get(real, key) {
    if (key === "query") return () => assert.fail("people were read");
    const value = Reflect.get(real, key);
    return typeof value === "function" ? value.bind(real) : value;
  } });
  for (const change of [{ environment: "production" as const }, { environment: "staging" as const }, { enabled: false }]) {
    assert.deepEqual(await sweepPropertyWatches(unread, { ...target, route: { ...route, ...change } }, now, { after: "x", limit: 1 }),
      { people: 0, captures: 0, failed: 0, after: "" });
  }
  // Same route ID and Homes tenant, but not the binding the watch was registered with: no ID, cursor or count.
  for (const change of [{ accountId: "rotated" }, { addressId: "rotated" }, { tenantId: "other" }]) {
    assert.deepEqual(await sweepPropertyWatches(db, { ...target, route: { ...route, ...change } }, now, { limit: 1 }),
      { people: 0, captures: 0, failed: 0, after: "" });
  }
  assert.deepEqual(await db.query("SELECT id FROM homes_search_events WHERE event_type='commerce_watch_refreshed'"), []);
  assert.deepEqual(await captured(db), []);
}));

test("a stop, applied or still waiting, is honoured while others are served", () => withWatchers(3, async (db, people) => {
  const [stopped, waiting, staying] = people;
  await setNotificationPurposeConsent(db, stopped!.userId, "apartment_match_alerts", false);
  const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message",
    providerEventId: "sweep-stop", conversationKey: waiting!.phone, payload: {}, now: asked });
  await recordNotificationIngress(db, event, { phone: waiting!.phone, routeId: route.routeId,
    routeBinding: notificationRouteBinding(route), command: { kind: "stop_all" }, occurredAt: asked });
  assert.equal((await sweepPropertyWatches(db, target, now)).captures, 1);
  assert.deepEqual(await captured(db), [staying!.userId]);
  await nothingSendable(db);
}));

test("a registration from an older binding takes no place in a page and is never named", () => withWatchers(3, async (db, people) => {
  const [, second, third] = people;
  assert.deepEqual(await sweepPropertyWatches(db, target, now, { limit: 1 }),
    { people: 1, captures: 1, failed: 0, after: second!.userId });
  assert.deepEqual(await sweepPropertyWatches(db, target, now, { after: second!.userId, limit: 1 }),
    { people: 1, captures: 1, failed: 0, after: third!.userId });
  assert.deepEqual(await sweepPropertyWatches(db, target, now, { after: third!.userId, limit: 1 }),
    { people: 0, captures: 0, failed: 0, after: "" });
}, { firstOnOlderAccount: true }));

const sendAt = "2026-08-04T09:00:05.000Z";
const COMMERCE_ROUTE = "commerce-primary";
const atSendTime = (t: TestContext) => t.mock.timers.enable({ apis: ["Date"], now: Date.parse(sendAt) });
const off = { enabled: false, environment: "test" as const, routes: new Map(), adapters: new Map() };
const testEnv = { APP_ENV: "test", APP_URL: "http://127.0.0.1", MOCK_WHATSAPP_PROVIDER: true } as RuntimeEnv;

/** Delivery composed on the test route with a mock provider. `free` is the zero-cost qualification. */
async function delivering(db: AppDatabase, free: PropertyDeliveryQualification["freeServiceMessage"] = async () => true,
  { certify = true } = {}) {
  const run = certify ? await certifyPropertyRoute(db, testEnv, route, "mock", asked) : undefined;
  const sent: WhatsAppOutboundMessage[] = [];
  const provider = { name: "mock", async sendMessage(message: WhatsAppOutboundMessage) {
    sent.push(message); return { providerMessageId: "wamid." + sent.length };
  } } as unknown as WhatsAppProvider;
  const property = composePropertyDelivery(db, testEnv, new Map([[route.routeId, route]]), new Map([[route.routeId, provider]]),
    new Map([[route.routeId, propertyCertificationTarget(testEnv, route, "mock")]]),
    { runtime: { ...off, clock: () => sendAt }, scope: false },
    { routeId: route.routeId, homesTenantId: "neo-homes", freeServiceMessage: free }, "neo-homes")!;
  const drain = async () => {
    for (let i = 0; i < 10; i += 1) await runDurableWorkerOnce(db, { inbox: () => ({}), notificationsEnabled: property.scope,
      outbox: (command) => dispatchNotification(db, command, property.runtime) }, { now: sendAt });
  };
  return { sent, property, drain, run };
}
const attempts = (db: AppDatabase) => db.query<{ estimated_minor: number | null; mode: string }>(
  "SELECT estimated_minor, mode FROM neo_notification_attempts WHERE state <> 'rejected'");

test("a saved search match reaches its person once, free in the window, with no cost claimed", () => withWatchers(2, async (db, people) => {
  const { sent, property, drain } = await delivering(db);
  assert.equal((await property.sweep(now)).captures, 2);
  assert.equal((await property.sweep(now)).captures, 0, "a second pass publishes nothing");
  await drain();
  await drain();
  assert.deepEqual(sent.map((message) => message.toPhoneNumber).sort(), people.map((person) => person.phone).sort());
  assert.equal(sent[0]!.messageType, "text");
  assert.equal(sent[0]!.body, "A home matching your saved search is available. Reply \u201cAny updates on the apartment?\u201d to see it.");
  assert.deepEqual(await attempts(db), [{ estimated_minor: null, mode: "in_session" }, { estimated_minor: null, mode: "in_session" }]);
}));

test("without the free qualification, or with a priced estimate, nothing is sent", (t) => { atSendTime(t); return withWatchers(1, async (db, people) => {
  const { sent, property, drain } = await delivering(db, async () => false);
  assert.equal((await property.sweep(now)).captures, 0);
  await drain();
  assert.deepEqual(sent, []);
  assert.deepEqual(await attempts(db), []);
  assert.equal(await property.available(route, people[0]!.phone), false);
  const free = (await delivering(db)).property;
  assert.equal((await free.sweep(now)).captures, 1);
  assert.equal(await free.available(route, people[0]!.phone), true);
  assert.equal(await free.available({ ...route, accountId: "rotated" }, people[0]!.phone), false);
  const intent = (await db.queryOne<{ intent: never }>("SELECT intent FROM neo_notification_intents"))!.intent;
  for (const [estimatedMinor, ok] of [[null, true], [0, true], [1, false]] as const)
    assert.equal(await free.runtime.hasBudget!(db, [intent], { estimatedMinor, currency: "NGN" }, sendAt), ok);
}); });

test("consent withdrawn, a stop or a home no longer available after publishing sends nothing", () => withWatchers(3, async (db, people) => {
  const [revoked, stopped, gone] = people;
  const { sent, property, drain } = await delivering(db);
  assert.equal((await property.sweep(now)).captures, 3);
  await setNotificationPurposeConsent(db, revoked!.userId, "apartment_match_alerts", false);
  const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message",
    providerEventId: "deliver-stop", conversationKey: stopped!.phone, payload: {}, now: asked });
  await recordNotificationIngress(db, event, { phone: stopped!.phone, routeId: route.routeId,
    routeBinding: notificationRouteBinding(route), command: { kind: "stop_all" }, occurredAt: now });
  await db.execute("UPDATE homes_listings SET status = 'withdrawn'");
  await drain();
  assert.deepEqual(sent, [], gone!.phone);
}));

for (const lose of ["qualification", "consent"] as const) {
  test(`${lose} lost after the attempt is reserved stops the send before transport`, () => withWatchers(1, async (db, [person]) => {
    let reserved = false;
    const { sent, property, drain } = await delivering(db, async (tx) => {
      // True until the attempt exists, so only the last check can see the change.
      const marked = !!await tx.queryOne("SELECT 1 FROM neo_notification_attempts WHERE state = 'started'");
      if (!marked) return true;
      reserved = true;
      if (lose === "qualification") return false;
      await setNotificationPurposeConsent(tx, person!.userId, "apartment_match_alerts", false);
      return true;
    });
    await property.sweep(now);
    await drain();
    assert.equal(reserved, true);
    assert.deepEqual(sent, []);
  }));
}

const serviceRate = (price: string, currency = "NGN") => ({
  provider: "Meta", product: "WhatsApp Business Platform", model: "",
  operation: "service message (delivered, non-template inside open customer-service window)", market: "NG",
  billingCategory: "messaging", unit: "delivered message", currency, unitPrice: price, tiers: [], freeAllowance: null,
  effectiveFrom: "2026-08-01", effectiveTo: null, sourceUrl: "https://example.com/rate", verifiedOn: "2026-08-01",
  confidence: "verified" as const,
});

test("no certification, or a revoked one, means no offer and no send", (t) => { atSendTime(t); return withWatchers(1, async (db, [person]) => {
  const none = await delivering(db, async () => true, { certify: false });
  assert.equal(await none.property.available(route, person!.phone), false);
  await none.property.sweep(now);
  await none.drain();
  assert.deepEqual(none.sent, []);
  assert.deepEqual(await attempts(db), []);
  const certified = await delivering(db);
  assert.equal(await certified.property.available(route, person!.phone), true);
  await revokeProviderCertification(db, { actor: { actorType: "admin", actorId: "fixture" },
    certificationRunId: certified.run!.id, reason: "fixture revocation", revokedAt: asked });
  assert.equal(await certified.property.available(route, person!.phone), false);
}); });

test("a certification revoked after publishing stops the send", () => withWatchers(1, async (db) => {
  const { sent, property, drain, run } = await delivering(db);
  assert.equal((await property.sweep(now)).captures, 1);
  await revokeProviderCertification(db, { actor: { actorType: "admin", actorId: "fixture" },
    certificationRunId: run!.id, reason: "fixture revocation", revokedAt: asked });
  await drain();
  assert.deepEqual(sent, []);
}));

for (const [label, price, currency] of [["a positive rate", "5", "NGN"], ["a price that cannot be converted", "0.0067", "USD"]] as const) {
  test(`${label} blocks the offer and the send`, (t) => { atSendTime(t); return withWatchers(1, async (db, [person]) => {
    const { sent, property, drain } = await delivering(db);
    assert.equal((await property.sweep(now)).captures, 1);
    await loadProviderPricing(db, [serviceRate(price, currency)]);
    assert.equal(await property.available(route, person!.phone), false);
    await drain();
    assert.deepEqual(sent, []);
  }); });
}

test("an unpriced market is refused and a zero rate is accepted", (t) => { atSendTime(t); return withWatchers(1, async (db, [person]) => {
  const { property } = await delivering(db);
  await loadProviderPricing(db, [serviceRate("0")]);
  assert.equal(await property.available(route, person!.phone), true);
  assert.equal(await property.available(route, "+447700900000"), false);
}); });

test("a marketing opt out that arrives as the attempt is reserved stops the alert", (t) => { atSendTime(t); return withWatchers(1, async (db, [person]) => {
  let reserved = false;
  const { sent, property, drain } = await delivering(db, async (tx) => {
    if (await tx.queryOne("SELECT 1 FROM neo_notification_attempts WHERE state = 'started'")) {
      reserved = true;
      await tx.execute(`INSERT INTO neo_notification_preferences (participant_id, marketing_opted_out) VALUES ($1, TRUE)
        ON CONFLICT (participant_id) DO UPDATE SET marketing_opted_out = TRUE`, [person!.userId]);
    }
    return true;
  });
  await property.sweep(now);
  await drain();
  assert.equal(reserved, true);
  assert.deepEqual(sent, []);
  assert.equal(await property.available(route, person!.phone), false);
}); });

test("delivery is composed only for this route's certified provider and mapped Homes tenant", () => withWatchers(0, async (db) => {
  const qualification = { routeId: route.routeId, homesTenantId: "neo-homes", freeServiceMessage: async () => true };
  const compose = (env: RuntimeEnv, name: string, { on = route, scope = false as boolean | { routeId: string },
    browse = "neo-homes", certifiedAs = name } = {}) => composePropertyDelivery(db, env, new Map([[on.routeId, on]]),
    new Map([[on.routeId, { name } as WhatsAppProvider]]),
    new Map([[on.routeId, propertyCertificationTarget(env, on, certifiedAs)]]), { runtime: off, scope }, qualification, browse);
  assert.ok(compose(testEnv, "mock"));
  assert.equal(compose(testEnv, "meta"), undefined, "a real provider is never used in test");
  assert.equal(compose({ APP_ENV: "production", APP_URL: "https://example.test" } as RuntimeEnv, "meta"), undefined);
  assert.equal(compose(testEnv, "mock", { scope: { routeId: "another" } }), undefined);
  assert.equal(compose(testEnv, "mock", { browse: "other-homes" }), undefined, "tenant mismatch");
  assert.equal(compose(testEnv, "mock", { certifiedAs: "meta" }), undefined, "another provider's certification");

  const on = { ...route, environment: "staging" as const };
  const staging = (mapping: Record<string, string> | undefined, extra: Partial<RuntimeEnv> = {}) => ({
    APP_ENV: "staging", APP_URL: "https://staging.example.test", PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-fixture", MOCK_WHATSAPP_PROVIDER: false,
    STAGING_PRIVATE_TURNS_ENABLED: true, STAGING_OPEN_ACCESS_ENABLED: true, STAGING_SAVED_REQUESTS_ENABLED: true,
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: on.accountId, META_WHATSAPP_PHONE_NUMBER_ID: on.addressId,
    STAGING_PRIVATE_HOMES_ROUTE: mapping && JSON.stringify(mapping), ...extra,
  }) as RuntimeEnv;
  const mapping = { catalogue: "local", tenantId: "neo", homesTenantId: "neo-homes", routeId: COMMERCE_ROUTE,
    accountId: on.accountId, addressId: on.addressId };
  const named = { ...on, routeId: COMMERCE_ROUTE };
  qualification.routeId = COMMERCE_ROUTE;
  assert.ok(compose(staging(mapping), "meta", { on: named }));
  assert.equal(compose(staging(undefined), "meta", { on: named }), undefined, "no mapping");
  assert.equal(compose(staging({ ...mapping, addressId: "another" }), "meta", { on: named }), undefined, "another number");
  qualification.homesTenantId = "other-homes";
  assert.equal(compose(staging(mapping), "meta", { on: named, browse: "other-homes" }), undefined, "tenant mismatch");
}));

test("staging evidence alone is not enough: it must be in date, for this route, with a rate known to be zero", () => withWatchers(0, async (db) => {
  const on = { ...route, environment: "staging" as const };
  const env = (verifiedAt: string, expiresAt: string) => ({
    APP_ENV: "staging", STAGING_PRIVATE_TURNS_ENABLED: true, STAGING_OPEN_ACCESS_ENABLED: true, STAGING_SAVED_REQUESTS_ENABLED: true,
    META_WHATSAPP_BUSINESS_ACCOUNT_ID: on.accountId, META_WHATSAPP_PHONE_NUMBER_ID: on.addressId,
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ catalogue: "local", tenantId: "neo", homesTenantId: "neo-homes",
      routeId: COMMERCE_ROUTE, accountId: on.accountId, addressId: on.addressId }),
    STAGING_PROPERTY_ALERT_ZERO_CHARGE: JSON.stringify({ routeId: COMMERCE_ROUTE, accountId: on.accountId,
      phoneNumberId: on.addressId, homesTenantId: "neo-homes", verifiedAt, expiresAt }),
  }) as RuntimeEnv;
  const named = { ...on, routeId: COMMERCE_ROUTE };
  const ask = (verifiedAt: string, expiresAt: string, candidate = named) => db.transaction((tx) =>
    stagingPropertyQualification(env(verifiedAt, expiresAt))!.freeServiceMessage(tx, { route: candidate, phone: "+2348100599700", at: sendAt }));
  assert.equal(stagingPropertyQualification({ APP_ENV: "staging" } as RuntimeEnv), undefined, "no evidence");
  assert.equal(await ask("2026-08-04T00:00:00Z", "2026-08-05T00:00:00Z"), false, "no rate record");
  await loadProviderPricing(db, [serviceRate("0")]);
  assert.equal(await ask("2026-08-04T00:00:00Z", "2026-08-05T00:00:00Z"), true);
  assert.equal(await ask("2026-08-01T00:00:00Z", "2026-08-04T09:00:00Z"), false, "expired");
  assert.equal(await ask("2026-08-04T10:00:00Z", "2026-08-05T00:00:00Z"), false, "not yet verified");
  assert.equal(stagingPropertyQualification(env("2026-08-01T00:00:00Z", "2026-08-09T00:00:00Z")), undefined, "longer than a week");
  assert.equal(await ask("2026-08-04T00:00:00Z", "2026-08-05T00:00:00Z", { ...named, addressId: "other" }), false, "another number");
}));

test("a match found while coverage has lapsed is kept, then sent once when it returns", () => withWatchers(3, async (db, people) => {
  let covered = false;
  const { sent, property, drain } = await delivering(db, async () => covered);
  assert.equal((await property.sweep(now)).captures, 0);
  await drain();
  assert.deepEqual(await captured(db), []);
  assert.deepEqual(await db.query("SELECT id FROM neo_notification_intents"), []);
  covered = true;
  assert.equal((await property.sweep(now)).captures, people.length);
  await drain();
  assert.equal((await property.sweep(now)).captures, 0);
  await drain();
  assert.deepEqual(sent.map((message) => message.toPhoneNumber).sort(), people.map((person) => person.phone).sort());
}));

/** What one watching person says, as a stored message from their number. */
function saying(db: AppDatabase, { userId, phone }: { userId: string; phone: string }) {
  let n = 0;
  return async (text: string, at = now) => {
    const eventId = `say-${phone}-${n += 1}`;
    const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message",
      providerEventId: route.routeId + ":" + eventId, conversationKey: route.routeId + ":" + phone, now: at,
      payload: { eventId, fromPhoneNumber: phone, channelRoute: { ...route }, body: text, messageType: "text" } });
    const context = canonicalEntryFromVerifiedRoute(route, phone, event.id)!;
    return (await db.transaction((tx) => propertyWatch(tx, { tenantId: "neo", routeId: route.routeId, homesBrowseTenantId: "neo-homes",
      userId, context, now: at, text, ...homeReading(text, true), deliveryAvailable: true, eventId, registerWatch: simulatedWatchRegistration({ ...target, userId }) })))!.body;
  };
}
const setRent = async (say: (text: string) => Promise<string>, amount: string) => {
  await say(`Change my apartment budget to ${amount}`);
  const reply = await say("Confirm change");
  assert.match(reply, /updated your search/i);
  assert.doesNotMatch(reply, /paused/i);
};

test("a search edited while its alert is queued still gets one alert for a home that matches", () => withWatchers(2, async (db, [edited, unchanged]) => {
  const { sent, property, drain } = await delivering(db);
  const say = saying(db, edited!);
  assert.equal((await property.sweep(now)).captures, 2);
  await setRent(say, "₦3.5m");
  assert.equal((await property.sweep(now)).captures, 0, "the first notice is still queued");
  await drain();
  assert.deepEqual(sent.map((message) => message.toPhoneNumber), [unchanged!.phone]);
  assert.equal((await property.sweep(now)).captures, 1);
  await drain();
  assert.deepEqual(sent.map((message) => message.toPhoneNumber), [unchanged!.phone, edited!.phone]);
  // Once told, neither another pass nor another edit sends it again.
  await setRent(say, "₦4m");
  for (let pass = 0; pass < 2; pass += 1) {
    assert.equal((await property.sweep(now)).captures, 0);
    await drain();
  }
  assert.equal(sent.length, 2);
}));

test("edits again and again before a send lead to one alert, and none when the home no longer fits", () => withWatchers(2, async (db, [kept, lowered]) => {
  const { sent, property, drain } = await delivering(db);
  await property.sweep(now);
  const [say, lower] = [saying(db, kept!), saying(db, lowered!)];
  await setRent(lower, "₦2m");
  for (const amount of ["₦3.5m", "₦4m", "₦3m"]) {
    await setRent(say, amount);
    await drain();
    assert.deepEqual(sent, [], amount);
    assert.equal((await property.sweep(now)).captures, 1, amount);
  }
  await drain();
  assert.deepEqual(sent.map((message) => message.toPhoneNumber), [kept!.phone]);
}));

const ANSWERS = ["declined", "showed interest in", "showed interest in and withdrew from", "asked a question about", "asked for photos of", "asked to visit",
  "asked to have inspected", "reported"] as const;
/** The person acts on the home through the given search's current match, or their only one. */
async function answerHome(db: AppDatabase, answer: typeof ANSWERS[number], person: { phone: string }, subscriptionId?: string) {
  const match = (await db.queryOne<{ id: string; seeker: string; listing: string }>(`SELECT id, seeker_participant_id AS seeker, listing_id AS listing
    FROM homes_matches WHERE status='eligible' AND ($1::text IS NULL OR subscription_id=$1)`, [subscriptionId ?? null]))!;
  const from = { tenantId: "neo-homes", matchId: match.id, seekerParticipantId: match.seeker, traceId: "answer", now };
  const renter = { tenantId: "neo-homes", participantId: match.seeker };
  if (answer === "declined") await declineHomesMatch(db, { ...from, sourceEventId: "decline" });
  else if (answer === "asked a question about") await requestHomesOperation(db, renter,
    { kind: "question", question: "Is there a borehole?", matchId: match.id, sourceEventId: "question" });
  else if (answer === "asked for photos of") await recordDispatch(db, renter, match.id, "interior", "photo", "photos");
  else if (answer === "asked to visit") await requestHomesSelfVisit(db, renter, match.id, "visit");
  else if (answer === "asked to have inspected") await db.execute(`INSERT INTO homes_inspection_requests
    (id,listing_version,tenant_id,listing_id,requester_participant_id,status,scope,source_event_id,created_at,updated_at)
    VALUES ('inspection',1,'neo-homes',$1,$2,'pending_assignment','Check the home','inspection',$3,$3)`, [match.listing, match.seeker, now]);
  else if (answer === "reported") await reportHomesListing(db, { tenantId: "neo-homes", listingId: match.listing, reporterParticipantId: match.seeker,
    reason: "Not available", sourceEventId: "report", now });
  else {
    const { interestId } = await stageHomesInterest(db, { ...from, actorId: person.phone, conversationIdentity: "answer", sourceEventId: "interest",
      expiresAt: "2026-08-04T10:00:00.000Z" });
    if (answer !== "showed interest in") await withdrawHomesInterest(db, { ...from, interestId, sourceEventId: "withdraw" });
  }
  return match;
}
const queued = async (db: AppDatabase) => Number((await db.queryOne<{ n: number }>(
  "SELECT count(*)::int AS n FROM neo_notification_deliveries WHERE state='queued'"))!.n);

for (const answer of ANSWERS)
  test(`an edit never brings back a home the person ${answer}`, (t) => { atSendTime(t); return withWatchers(1, async (db, [person]) => {
    const { sent, property, drain } = await delivering(db);
    await property.sweep(now);
    const match = await answerHome(db, answer, person!);
    await setRent(saying(db, person!), "₦3.5m");
    // A later change to the search may replace the saved status of the old match.
    await db.execute("UPDATE homes_matches SET status='stale' WHERE id=$1", [match.id]);
    for (let pass = 0; pass < 2; pass += 1) {
      await drain();
      assert.equal((await property.sweep(now)).captures, 0);
    }
    assert.equal((await db.query("SELECT id FROM homes_matches WHERE status='eligible'")).length, 1, "the home still matches");
    assert.deepEqual(sent, []);
  }); });

for (const answer of ANSWERS)
  test(`a queued alert is dropped once the person ${answer} the home through another search`, (t) => { atSendTime(t); return withWatchers(1, async (db, [person]) => {
    const { sent, property, drain } = await delivering(db);
    await property.sweep(now);
    await setRent(saying(db, person!), "₦3.5m");
    await drain();
    assert.equal((await property.sweep(now)).captures, 1);
    assert.equal(await queued(db), 1, "the second alert waits");
    await secondSearch(db);
    await property.sweep(now);
    await answerHome(db, answer, person!, "second");
    assert.equal((await db.query("SELECT id FROM homes_matches WHERE status='eligible' AND subscription_id<>'second'")).length, 1,
      "the search that queued it still matches");
    for (let pass = 0; pass < 2; pass += 1) {
      await drain();
      assert.equal((await property.sweep(now)).captures, 0);
    }
    assert.equal(await queued(db), 0);
    assert.deepEqual(sent, []);
  }); });

test("an answer given as the alert is about to go still stops it", () => withWatchers(1, async (db, [person]) => {
  const { sent, property, drain } = await delivering(db);
  await secondSearch(db);
  await property.sweep(now);
  // The answer comes through the search that did not queue the alert.
  const other = (await db.queryOne<{ id: string }>(`SELECT subscription_id AS id FROM homes_matches m WHERE NOT EXISTS
    (SELECT 1 FROM neo_notification_intents i WHERE i.intent->'data'->>'reference'=m.id)`))!.id;
  const last = property.runtime.sendStillFree!;
  let answered = 0;
  property.runtime.sendStillFree = async (...args) => {
    if (!answered++) await answerHome(db, "declined", person!, other);
    return await last(...args);
  };
  await drain();
  await property.sweep(now);
  await drain();
  assert.equal(answered, 1);
  assert.deepEqual(sent, []);
}));

test("a home answered before its first alert is queued gets none, and someone else still hears about it", (t) => { atSendTime(t); return withWatchers(2, async (db, [person, other]) => {
  let covered = false;
  const { sent, property, drain } = await delivering(db, async () => covered);
  assert.equal((await property.sweep(now)).captures, 0, "the home is matched, and no alert is queued yet");
  covered = true;
  const search = (await db.queryOne<{ id: string }>("SELECT subscription_id AS id FROM homes_search_events WHERE actor_id=$1", [person!.userId]))!.id;
  await answerHome(db, "asked a question about", person!, search);
  assert.equal((await property.sweep(now)).captures, 1);
  await drain();
  assert.deepEqual(sent.map((message) => message.toPhoneNumber), [other!.phone]);
}); });

/** The person opens the home and its cover photo cannot be prepared, so Neo asks staff for another one. */
async function openWithBrokenPhoto(db: AppDatabase, match: { id: string; seeker: string }) {
  const renter = { tenantId: "neo-homes", participantId: match.seeker };
  await db.execute("UPDATE homes_listings SET matched_media_permission=TRUE");
  await db.execute("UPDATE homes_listing_media SET status='approved'");
  const broken: UploadStorage = { ...storage, async get() { throw new Error("photo unavailable"); } };
  const shown = await homesMediaPreview(db, { tenantId: "neo-homes", sourceEventId: "open", routeId: route.routeId, uploadStorage: broken,
    mediaConfig: { baseUrl: "http://127.0.0.1", secret: "synthetic-media-secret" } }, renter, await homesPropertyDetail(db, renter, match.id));
  assert.equal(shown.outcome, "homes_property_photo_failed");
}
/** The task exactly as the version before this rule saved it. Its words are spelled out so a change to them fails here. */
const openOnOlderWorker = (db: AppDatabase, match: { id: string; seeker: string; listing: string }) =>
  requestHomesOperation(db, { tenantId: "neo-homes", participantId: match.seeker }, { kind: "question", matchId: match.id, sourceEventId: "open",
    question: `Approved photo for Home ${match.listing.slice(0, 8)} could not be prepared. Staff should obtain a usable permitted replacement.` });

for (const replaced of [false, true]) for (const by of ["this worker", "an older worker and retried by this one", "this worker and retried by an older one"])
  test(`a home opened with a failing photo, saved by ${by}, makes one staff task and keeps its ${replaced ? "replacement" : "first"} alert`, (t) => { atSendTime(t); return withWatchers(1, async (db, [person]) => {
    let covered = replaced;
    const { sent, property, drain } = await delivering(db, async () => covered);
    assert.equal((await property.sweep(now)).captures, replaced ? 1 : 0);
    const match = (await db.queryOne<{ id: string; seeker: string; listing: string }>(
      "SELECT id, seeker_participant_id AS seeker, listing_id AS listing FROM homes_matches"))!;
    if (by.startsWith("an older")) await openOnOlderWorker(db, match);
    await openWithBrokenPhoto(db, match);
    if (by.endsWith("an older one")) await openOnOlderWorker(db, match);
    assert.deepEqual(await db.query("SELECT source_event_id AS event, match_id AS match FROM homes_operations_tasks"), [{ event: "open", match: match.id }]);
    covered = true;
    if (replaced) {
      await setRent(saying(db, person!), "₦3.5m");
      await drain();
    }
    assert.equal((await property.sweep(now)).captures, 1);
    await drain();
    assert.deepEqual(sent.map((message) => message.toPhoneNumber), [person!.phone]);
  }); });

test("a listing changed while its alert is queued still gets one alert when it matches", () => withWatchers(1, async (db) => {
  const { sent, property, drain } = await delivering(db);
  await property.sweep(now);
  const home = (await db.queryOne<{ id: string }>("UPDATE homes_listings SET rent_minor_units=290000000, version=version+1 RETURNING id"))!.id;
  await drain();
  assert.deepEqual(sent, []);
  await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: home, now, routeId: "homes-primary",
    channelAddress: { businessAccountId: "homes", phoneNumberId: "homes" }, sourceEventId: "changed", traceId: "changed" });
  for (const captures of [1, 0]) {
    assert.equal((await property.sweep(now)).captures, captures);
    await drain();
  }
  assert.equal(sent.length, 1);
}));

for (const [label, state, reason] of [["sent", "accepted", null], ["sent with an unknown result", "unknown", "provider_outcome_unknown"],
  ["held", "held", "budget_unavailable"], ["refused by the provider", "failed", "provider_rejected"], ["stopped", "suppressed", "opted_out"],
  ["withdrawn", "suppressed", "consent_required"]] as const)
  test(`an edit never repeats a notice that was ${label}`, () => withWatchers(1, async (db, [person]) => {
    const { sent, property, drain } = await delivering(db);
    await property.sweep(now);
    await db.execute("UPDATE neo_notification_deliveries SET state=$1, reason_code=$2", [state, reason]);
    await db.execute("UPDATE outbox_commands SET status='completed' WHERE command_type='neo_notification'");
    await setRent(saying(db, person!), "₦3.5m");
    assert.equal((await property.sweep(now)).captures, 0);
    await drain();
    assert.deepEqual(sent, []);
    assert.equal((await db.query("SELECT id FROM neo_notification_intents")).length, 1);
  }));

test("one person without coverage does not hold back the others", () => withWatchers(3, async (db, [first, ...others]) => {
  let covered = others.map((person) => person.phone);
  const { sent, property, drain } = await delivering(db, async (_, input) => covered.includes(input.phone));
  assert.equal((await property.sweep(now)).captures, 2);
  covered = [first!.phone, ...covered];
  assert.equal((await property.sweep(now)).captures, 1);
  await drain();
  assert.equal(sent.length, 3);
}));

test("estate preference survives restart and later publications respect edits and availability", () => withWatchers(1, async (db, [person], reopen) => {
  const sweep = async (at = now) => {
    const pass = await sweepPropertyWatches(reopen(), target, at);
    assert.equal(pass.failed, 0);
    return pass.captures;
  };
  const publish = async (suffix: string) => {
    const home = await seedListing(db, "+23481005997" + suffix, "Karsana, Abuja", 9.1, 7.3,
      { apartmentType: "One-bedroom flat", rentMinorUnits: 300000000 });
    return home.id;
  };
  const match = async (listingId: string) => {
    const result = await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId, now, routeId: "homes-primary",
      channelAddress: { businessAccountId: "homes", phoneNumberId: "homes" }, sourceEventId: listingId, traceId: listingId });
    assert.equal(result.queuedAlerts, 0);
    return result.eligible.length;
  };
  assert.equal(await sweep("2026-08-03T09:50:00.000Z"), 0);
  assert.equal((await db.query("SELECT id FROM homes_listings")).length, 0);
  assert.deepEqual(await db.query("SELECT preferences FROM homes_search_subscriptions"), [{ preferences: "in an estate" }]);
  const gone = await publish("91");
  assert.equal(await match(gone), 1);
  await db.execute("UPDATE homes_listings SET status='withdrawn' WHERE id=$1", [gone]);
  assert.equal(await match(gone), 0);
  assert.equal(await sweep(), 0);
  const edited = await publish("92");
  assert.equal(await match(edited), 1);
  await db.execute("UPDATE homes_listings SET rent_minor_units=400000000, version=version+1 WHERE id=$1", [edited]);
  assert.equal(await match(edited), 0);
  assert.equal(await sweep(), 0);
  const fresh = await publish("93");
  assert.equal(await match(fresh), 1);
  await match(fresh);
  assert.equal(await sweep(), 1);
  assert.equal(await sweep(), 0);
  assert.deepEqual(await captured(db), [person!.userId]);
  await nothingSendable(db);
}, { empty: true, registeredAt: "2026-08-03T09:45:00.000Z", question: "I’m looking for a one-bedroom apartment in Karsana, preferably in an estate. My budget is ₦3 million per year." }));

/** A second active search from the same owner with a higher ceiling, on the same verified route. */
async function secondSearch(db: AppDatabase) {
  await db.execute(`INSERT INTO homes_search_subscriptions SELECT (jsonb_populate_record(s,
    '{"id":"second","source_event_id":"second","max_rent_minor_units":350000000}'::jsonb)).*
    FROM homes_search_subscriptions s`);
  await db.execute(`INSERT INTO homes_search_events SELECT (jsonb_populate_record(e,
    '{"id":"second-registration","subscription_id":"second"}'::jsonb)).*
    FROM homes_search_events e WHERE event_type='commerce_watch_registered'
      AND subscription_version=(SELECT version FROM homes_search_subscriptions s WHERE s.id=e.subscription_id)`);
}

for (const declined of [false, true]) test(`with two searches, editing the one whose alert is queued ${declined ? "after declining the home sends nothing" : "still leads to one alert"}`, () => withWatchers(1, async (db, [person]) => {
  await secondSearch(db);
  const { sent, property, drain } = await delivering(db);
  assert.equal((await property.sweep(now)).captures, 2);
  const queued = (await db.queryOne<{ id: string; search: string; seeker: string }>(`SELECT m.id, m.subscription_id AS search, m.seeker_participant_id AS seeker
    FROM homes_matches m JOIN neo_notification_intents i ON i.intent->'data'->>'reference'=m.id`))!;
  if (declined) await declineHomesMatch(db, { tenantId: "neo-homes", matchId: queued.id, seekerParticipantId: queued.seeker, sourceEventId: "decline", traceId: "decline", now });
  // The edited search no longer fits. The other one still does.
  await db.execute("UPDATE homes_search_subscriptions SET max_rent_minor_units=200000000, version=version+1 WHERE id=$1", [queued.search]);
  await drain();
  assert.equal(sent.length, 0);
  for (let pass = 0; pass < 3; pass += 1) {
    await property.sweep(now);
    await drain();
  }
  assert.deepEqual(sent.map((message) => message.toPhoneNumber), declined ? [] : [person!.phone]);
}));

test("overlapping watches keep both matches but prepare only one notice per person and home", () => withWatchers(1, async (db, [person], reopen) => {
  await secondSearch(db);
  const capture = async (expectedMatches: number) => {
    const pass = await sweepPropertyWatches(reopen(), { ...target, deliver: true, covered: async () => true }, now);
    assert.deepEqual(pass, { people: 1, failed: 0, captures: expectedMatches, after: "" });
    assert.deepEqual(await db.query("SELECT participant_id FROM neo_notification_intents"), [{ participant_id: person!.userId }]);
  };
  // Each matching search records a capture. The person gets only one notification intent for this home.
  await capture(2);
  await capture(0);
  assert.equal((await db.query("SELECT DISTINCT subscription_id FROM homes_matches WHERE status='eligible'")).length, 2);
  const home = await seedListing(db, "+2348100599794", "Karsana, Abuja", 9.1, 7.3,
    { apartmentType: "One-bedroom flat", rentMinorUnits: 320000000 });
  const result = await evaluateHomesListingMatches(db, { tenantId: "neo-homes", listingId: home.id, now, routeId: "homes-primary",
    channelAddress: { businessAccountId: "homes", phoneNumberId: "homes" }, sourceEventId: home.id, traceId: home.id });
  assert.deepEqual(result.eligible.map(m => m.subscriptionId), ["second"]);
  await db.execute("UPDATE homes_search_subscriptions SET max_rent_minor_units=290000000,version=version+1 WHERE id='second'");
  await capture(0);
}));
