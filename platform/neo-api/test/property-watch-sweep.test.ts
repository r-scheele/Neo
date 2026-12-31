import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { propertyWatch } from "../../../whatsapp/neo-commerce/src/property-watch";
import { sweepPropertyWatches } from "../../../whatsapp/neo-commerce/src/property-watch-sweep";
import { simulatedWatchRegistration } from "../../../whatsapp/neo-commerce/src/property-watch-worker";
import { createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { receiveInboxEvent } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";
import {
  notificationRouteBinding, recordNotificationIngress, setNotificationPurposeConsent,
} from "../src/shared/notifications/preferences";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import type { UploadStorage } from "../src/shared/uploads";
import {
  addHomesListingMedia, createOrResumeHomesListingDraft, publishHomesListing, setHomesListingLocation,
  stageHomesListingPublication, updateHomesListingDetails, replaceHomesListingFee, type HomesListing, type HomesListingFee,
} from "../src/homes/homes-listings";
import { confirmFixtureRentalCosts } from "./homes-rental-cost-fixture";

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
  { firstOnOlderAccount = false } = {}) {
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
      for (const [step, text] of ["I’m looking for a one-bedroom apartment in Karsana. My budget is like 3m per year.",
        "Notify me", "Flexible", "Allow alerts"].entries()) {
        // Allow alerts is honoured only for a stored inbound message from a verified sender.
        const eventId = `sweep-${i}-${step}`;
        const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message",
          providerEventId: route.routeId + ":" + eventId, conversationKey: route.routeId + ":" + phone, now: asked,
          payload: { eventId, fromPhoneNumber: phone, channelRoute: { ...route }, body: text, messageType: "text" } });
        const context = canonicalEntryFromVerifiedRoute(route, phone, event.id)!;
        await db.transaction((tx) => propertyWatch(tx, { tenantId: "neo", routeId: route.routeId,
          homesBrowseTenantId: "neo-homes", userId, context, now: asked, text, deliveryAvailable: true,
          eventId, registerWatch: register }));
      }
      await db.execute(
        "INSERT INTO neo_notification_windows(participant_id,route_id,route_binding,last_inbound_at) VALUES ($1,$2,$3,$4)",
        [userId, route.routeId, notificationRouteBinding(route), asked]);
    }
    assert.equal((await db.query("SELECT id FROM homes_search_events WHERE event_type='commerce_watch_registered'")).length, count);
    await seedListing(db, "+2348100599799", "Karsana, Abuja", 9.1, 7.3,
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
