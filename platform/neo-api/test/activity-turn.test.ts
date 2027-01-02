import "./support/block-network";
import { homeReading } from "./support/home-reading";
import { propertyWatch } from "../../../whatsapp/neo-commerce/src/property-watch";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { activityIntent, activityReply, reminderActivityStatus } from "../../../whatsapp/neo-commerce/src/activity-turn";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { changeDemandRequest, createDemandRequest } from "../src/neo-core/demand-requests";
import { setNotificationPreferences } from "../src/shared/notifications/preferences";
import type { WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";
import { insertFixtureHomesParticipant, insertFixtureUser } from "./canonical-participant-fixture";
import { approvePersonalItem } from "./personal-approval-fixture";
import { alertRoute } from "./neo-demand-receipt-fixture";

const ADA = "+2348000000401", BOLA = "+2348000000402", CHIKA = "+2348000000403";
const event: WhatsAppInboundWebhookEvent = {
  eventId: "activity", providerMessageId: "activity", fromPhoneNumber: ADA, messageType: "text",
  rawPayload: {}, channelRoute: alertRoute, body: "What are you currently doing for me?",
};
const facts = (name: string) => ({ name, priceKobo: 35000000, quantity: 1, condition: "used", area: "Tanke",
  faults: [], acceptsOffers: true, fulfilment: "pickup", durationDays: 7 });

test("only whole activity questions are claimed", () => {
  for (const body of [event.body!, "what are you doing for me", "What are you working on for me??", "what are you tracking for me.",
    "What are you monitoring for me", "my activity", "Show my activity", "Show me everything I’m tracking.", "Show me everything I'm tracking."]) assert.ok(activityIntent({ ...event, body }), body);
  for (const body of ["what are you doing", "what are you doing for me today, find a phone", "cancel my activity",
    "my requests", "stop", "Show me everything I’m tracking and stop it"]) assert.equal(activityIntent({ ...event, body }), false, body);
  assert.equal(activityIntent({ ...event, forwarded: true }), false);
  assert.equal(activityIntent({ ...event, messageType: "image" }), false);
});

test("the overview distinguishes scheduled, accepted and delivered reminders", () => {
  assert.equal(reminderActivityStatus({ state: "scheduled" }), "scheduled");
  assert.equal(reminderActivityStatus({ state: "sent", lastSend: "sent" }), "delivery unconfirmed");
  assert.equal(reminderActivityStatus({ state: "scheduled", lastSend: "sent" }), "scheduled, last delivery unconfirmed");
  assert.equal(reminderActivityStatus({ state: "scheduled", lastSend: "delivered" }), "scheduled, last reminder delivered");
  assert.equal(reminderActivityStatus({ state: "delivered", lastSend: "delivered" }), "delivered");
});

test("the summary holds only what the sender owns or takes part in, and writes nothing", async t => {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  await insertFixtureUser(db, "ada", ADA);
  await insertFixtureUser(db, "bola", BOLA);
  await insertFixtureUser(db, "chika", CHIKA);
  const ask = (userId = "ada", change: Partial<WhatsAppInboundWebhookEvent> = {}) =>
    db.transaction(tx => activityReply(tx, { ...event, ...change }, userId, new Date().toISOString()));

  assert.match(await ask(), /^I don’t see an active saved request/);

  async function want(userId: string, product: string, confirm: boolean) {
    const { request } = await createDemandRequest(db, userId, { sourceKey: randomUUID(), requirements: {
      product, condition: "any", location: { area: "Tanke", flexibility: "anywhere" }, priceCeiling: null } });
    return confirm ? changeDemandRequest(db, userId, request.id, "confirm", request.version) : request;
  }
  await want("ada", "Generator", true);
  await want("ada", "Blender", false);
  const gone = await want("ada", "Cancelled kettle", true);
  await changeDemandRequest(db, "ada", gone.id, "cancel", gone.version);
  await want("bola", "Secret camera", true);

  async function item(reference: string, owner: string, state: "draft" | "published" | "paused" | "sold", name: string, approved = false) {
    const body = JSON.stringify(facts(name));
    await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,web_facts,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6)`, [reference, owner, state, body, state === "draft" ? null : body,
      state === "draft" ? null : new Date(Date.now() + 86_400_000).toISOString()]);
    if (approved) await approvePersonalItem(db, reference, facts(name), "neo", 1);
  }
  await item("a-live", "ada", "published", "Ada phone", true);
  await item("b-held", "ada", "published", "Held laptop");
  await item("c-draft", "ada", "draft", "Draft chair");
  await item("d-sold", "ada", "sold", "Sold table");
  await item("e-other", "bola", "published", "Bola bike", true);

  async function offer(id: string, buyer: string, owner: string, reference: string, recipient: string) {
    await db.execute(`INSERT INTO item_interests(id,tenant_id,buyer_id,owner_id,reference,listing_version,revision,state,expires_at)
      VALUES ($1,'neo',$2,$3,$4,1,1,'pending',clock_timestamp()+interval '1 day')`, [id, buyer, owner, reference]);
    await db.execute("INSERT INTO item_proposals(exchange_id,revision,sender_id,recipient_id,amount_kobo) VALUES ($1,1,$2,$3,31000000)",
      [id, recipient === owner ? buyer : owner, recipient]);
  }
  await offer("to-ada", "bola", "ada", "a-live", "ada");
  await offer("from-ada", "ada", "bola", "e-other", "bola");
  await offer("not-ada", "chika", "bola", "e-other", "bola");

  await insertFixtureHomesParticipant(db, "home-ada", ADA);
  await insertFixtureHomesParticipant(db, "home-bola", BOLA);
  await db.execute("UPDATE homes_participants SET user_id='ada' WHERE id='home-ada'");
  await db.execute("UPDATE homes_participants SET user_id='bola' WHERE id='home-bola'");
  const now = new Date().toISOString();
  for (const [id, participant, area] of [["s-ada", "home-ada", "Tanke"], ["s-bola", "home-bola", "Secret Estate"]]) {
    await db.execute(`INSERT INTO homes_search_subscriptions(id,tenant_id,participant_id,conversation_identity,source_route_id,
      source_event_id,status,apartment_type,area_label,created_at,updated_at)
      VALUES ($1,'neo-homes',$2,'c','homes-primary',$1,'active','Self-contain',$3,$4,$4)`, [id, participant, area, now]);
    await db.execute(`INSERT INTO homes_listings(id,tenant_id,owner_participant_id,conversation_identity,source_route_id,
      source_event_id,status,apartment_type,area_label,created_at,updated_at)
      VALUES ($1,'neo-homes',$2,'c','homes-primary',$1,'review','Flat',$3,$4,$4)`, ["l-" + id, participant, area, now]);
  }
  const state = () => Promise.all(["neo_demand_requests", "neo_personal_items", "item_interests", "homes_search_subscriptions", "homes_listings"]
    .map(table => db.query(`SELECT * FROM ${table} ORDER BY 1`)));
  const before = await state();

  const reply = await ask();
  for (const line of ["Saved requests (2):", "• Generator: saved, alerts off", "• Blender: waiting for your confirmation",
    "Your personal listings (3):", "• Ada phone: live", "• Held laptop: published, but not currently visible", "• Draft chair: draft, not public",
    "Home searches (1):", "• Self-contain, Tanke: saved search, no active alerts", "Your home listings (1):", "• Flat, Tanke: in review",
    "Offer conversations: 1 waiting for your reply, 1 waiting for the other person.", "This doesn’t cover orders"]) {
    assert.ok(reply.includes(line), line + "\n" + reply);
  }
  assert.doesNotMatch(reply, /Secret|Bola|Sold table|Cancelled|234800|350,?000|310,?000|to-ada/);
  assert.deepEqual(await state(), before);

  await db.execute(`UPDATE homes_search_subscriptions SET notification_consent=TRUE,
    notification_consent_at=$1, notification_consent_event_id='consent' WHERE id='s-ada'`, [now]);
  assert.match(await ask(), /Self-contain, Tanke: monitoring active/);
  await setNotificationPreferences(db, "ada", { optedOut: true });
  assert.match(await ask(), /Self-contain, Tanke: monitoring active/);
  await setNotificationPreferences(db, "ada", { optedOut: false });

  // Activity must respect the deadline before the expiry worker updates either status.
  const past = new Date(Date.parse(now) - 1000).toISOString();
  const future = new Date(Date.parse(now) + 1000).toISOString();
  for (const expiry of [past, now, future, null]) {
    await db.execute("UPDATE homes_search_subscriptions SET expires_at=$1 WHERE id='s-ada'", [expiry]);
    await db.execute("UPDATE homes_listings SET status='published', expires_at=$1 WHERE id='l-s-ada'", [expiry]);
    const summary = await db.transaction(tx => activityReply(tx, event, "ada", now));
    const visible = expiry === null || expiry === future;
    assert.equal(summary.includes("Self-contain, Tanke: monitoring active"), visible, `search expiry ${expiry}`);
    assert.equal(summary.includes("Flat, Tanke: published"), visible, `listing expiry ${expiry}`);
  }

  const route = event.channelRoute!;
  for (const refused of [await ask("bola"), await ask("ada", { channelRoute: undefined }),
    await ask("ada", { channelRoute: { ...route, enabled: false } }), await ask("ada", { forwarded: true }),
    await ask("ada", { fromPhoneNumber: CHIKA })]) assert.equal(refused, "I can’t show your activity here. Nothing was changed.");

  await db.execute("INSERT INTO item_blocks(tenant_id,blocker_id,blocked_id) VALUES ('neo','bola','ada')");
  assert.doesNotMatch(await ask(), /Offer conversations/);

  await db.execute("INSERT INTO neo_task_erased_participants(participant_id,privacy_request_id) VALUES ('ada','request')");
  assert.equal(await ask(), "I can’t show your activity here. Nothing was changed.");
});

test("activity shows a mapped saved rental once, only for the verified conversation owner", async t => {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  await insertFixtureUser(db, "ada", ADA);
  await insertFixtureUser(db, "bola", BOLA);
  const now = new Date().toISOString();
  const tenant = "neo-homes";
  const saved = await db.transaction(tx => propertyWatch(tx, {
    tenantId: alertRoute.tenantId, routeId: alertRoute.routeId, homesBrowseTenantId: tenant,
    userId: "ada", eventId: randomUUID(), now,
    text: "I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.", ...homeReading("I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year."),
  }));
  assert.match(saved!.body, /saved your search/);
  const ask = (mapped?: string, user = "ada", phone = ADA, route = alertRoute) => db.transaction(tx =>
    activityReply(tx, { ...event, body: "Show me everything I’m tracking.", channelRoute: route, fromPhoneNumber: phone },
      user, now, true, mapped));
  const owner = await db.queryOne<{ id: string; user_id: string | null }>(
    "SELECT id,user_id FROM homes_participants WHERE tenant_id=$1 AND canonical_phone=$2", [tenant, ADA]);
  assert.equal(owner?.user_id, null);
  await db.execute(`INSERT INTO homes_search_subscriptions(id,tenant_id,participant_id,conversation_identity,source_route_id,
    source_event_id,status,area_label,created_at,updated_at)
    VALUES ('native',$1,$2,'native','homes-primary','native','active','Private Estate',$3,$3)`, [tenant, owner!.id, now]);
  const summary = await ask(tenant);
  assert.doesNotMatch(summary, /Private Estate/);
  assert.match(summary, /Home searches \(1\):\n• .*Karsana: saved search, no active alerts/);
  await db.execute(`UPDATE homes_search_subscriptions SET status='active', commerce_watch_step='watching', notification_consent=TRUE,
    notification_consent_at=$2, notification_consent_event_id='consent' WHERE participant_id=$1 AND commerce_watch_step IS NOT NULL`, [owner!.id, now]);
  assert.match(await ask(tenant), /Karsana: monitoring active/);
  await setNotificationPreferences(db, "ada", { optedOut: true });
  assert.match(await ask(tenant), /Karsana: saved search, no active alerts/);
  await setNotificationPreferences(db, "ada", { optedOut: false });
  await db.execute(`INSERT INTO homes_mobile_notification_preferences(tenant_id,participant_id,kind,enabled,updated_at)
    VALUES ($1,$2,'match_alert',FALSE,$3)`, [tenant, owner!.id, now]);
  assert.match(await ask(tenant), /Karsana: saved search, no active alerts/);
  assert.doesNotMatch(await ask(), /Karsana/);
  assert.doesNotMatch(await ask("other"), /Karsana/);
  assert.doesNotMatch(await ask(tenant, "bola", BOLA), /Karsana/);
  assert.doesNotMatch(await ask(tenant, "bola", ADA), /Karsana/);
  assert.doesNotMatch(await ask(tenant, "ada", ADA, { ...alertRoute, routeId: "other" }), /Karsana/);
  await db.execute("UPDATE homes_participants SET user_id='ada' WHERE id=$1", [owner!.id]);
  const linked = await ask(tenant);
  assert.match(linked, /Home searches \(2\):/);
  assert.match(linked, /Private Estate/);
  assert.equal(linked.match(/Karsana/g)?.length, 1);
  assert.doesNotMatch(await ask("other"), /Karsana/);
  await db.execute("UPDATE homes_participants SET user_id='bola' WHERE id=$1", [owner!.id]);
  assert.doesNotMatch(await ask(tenant), /Karsana/);
  assert.doesNotMatch(await ask(tenant, "bola", BOLA), /Karsana/);
  await db.execute("UPDATE homes_participants SET user_id=NULL WHERE id=$1", [owner!.id]);
  await db.execute("UPDATE users SET phone_number=$1 WHERE id='ada'", [CHIKA]);
  await insertFixtureUser(db, "replacement", ADA);
  assert.doesNotMatch(await ask(tenant, "replacement"), /Karsana/);
});

test("only direct, enabled activity navigation accepts a tap or a typed label", () => {
  const tap = { ...event, messageType: "interactive" as const, body: "activity:times" };
  assert.ok(activityIntent(tap, true));
  assert.ok(activityIntent({ ...event, body: "Reminder times" }, true));
  assert.equal(activityIntent(tap, false), false);
  assert.equal(activityIntent({ ...tap, forwarded: true }, true), false);
  assert.equal(activityIntent({ ...event, body: tap.body }, true), false);
  assert.equal(activityIntent({ ...tap, body: "activity:unknown" }, true), false);
});
