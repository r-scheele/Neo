import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import type { ConversationPlan } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { getInboxEvent, ProviderResponseError, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { privacyFulfilmentRegistry } from "../src/shared/privacy-fulfilment";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

type Meaning = Pick<ConversationPlan, "purpose" | "intents" | "openItem" | "extractedEntities"> & Partial<Pick<ConversationPlan, "intent" | "unclear">>;
/** What the model understands of ordinary words while a home is open. No rule in Neo's code knows these sentences. */
const meanings: [RegExp, Meaning][] = [
  [/message me when|notify me (?:when|about)|alert me about|alerts? for this|let me know when/i, { purpose: "request_home_alert" }],
  [/interest\s+registered|watching for me|save my apartment search|any updates?\?|did you find|check am|check it again|can you check/i, { purpose: "resume_home" }],
];
const correction = /^(?:I meant|Actually(?: in)?|Area is|in|Is there any area listed in) (\p{L}+)\??$/iu;
/** `understood`: what the model makes of one message. Null: it is not about a home. */
const understood = new Map<string, Meaning | null>();
/** The planner fails on these. */
const unreadable = new Set<string>();
const planner: typeof mockConversationPlanner = { ...mockConversationPlanner, async plan(input) {
  const body = input.body?.trim() ?? "";
  if (unreadable.has(body)) throw new Error("The planner is down.");
  const plan = await mockConversationPlanner.plan(input), { purpose: _, openItem: __, ...rest } = plan;
  const area = correction.exec(body)?.[1];
  const said = understood.has(body) ? understood.get(body) : !input.openItems?.length ? undefined
    : area ? { purpose: "change_home" as const, extractedEntities: { location: area } } : meanings.find(([words]) => words.test(body))?.[1];
  return said === null ? { ...rest, intent: "unknown", extractedEntities: {} } : said ? { ...rest, intent: "unknown", extractedEntities: {}, ...said } : plan;
} };

async function setup(t: TestContext, { queued = false } = {}) {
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
  const offline = new Set(["+2348019700033"]);
  const replies: string[] = [], sent: string[] = [];
  const buttons: {id: string; title: string}[] = [];
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      if (queued && message.messageType === "interactive") throw new ProviderResponseError("Unsupported message.", { error: { code: 131009 } }, 400);
      replies.push(message.body ?? "");
      const providerMessageId = randomUUID(); sent.push(providerMessageId);
      buttons.splice(0, buttons.length, ...(message.interactive?.type === "button" ? message.interactive.buttons : []));
      return { providerMessageId };
    } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: planner,
    whatsappDeliveryMode: queued ? "outbox" : "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: false, commerceEnabled: true, privateTurnsEnabled: true,
    reminderDeliveryAvailable: async () => true,
    homesBrowseTenantId: "neo-homes", propertyDeliveryAvailable: async (_, phone) => !offline.has(phone),
  });
  async function send(phone: string, body: string, messageType = "text", quotedMessageId?: string) {
    t.mock.timers.tick(1000);
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone,
      messageType, body, quotedMessageId, occurredAt: new Date().toISOString(),
      channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId } });
    const receipt = await receiveWhatsAppCallback(db, {
      provider: mockWhatsAppProvider, rawBody, environment: "test", allowMockNotificationRoute: true,
      channelRoutes: createChannelRouteDirectory(route),
      signature: "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(rawBody).digest("hex"),
    });
    replies.length = 0;
    await handlers.inbox(await getInboxEvent(db, receipt.event.id));
    // The direct inbox handler has no worker to mark this signed turn complete.
    await db.execute("UPDATE inbox_events SET status='completed', completed_at=$1 WHERE id=$2",
      [new Date().toISOString(), receipt.event.id]);
    for (let pass = 0; queued && pass < 6; pass += 1) await runDurableWorkerOnce(db, handlers);
    return replies.join(" ");
  }
  const question = "I’m looking for a one-bedroom apartment in Karsana, preferably an estate. My budget is like 3m per year.";
  return { db, send, question, buttons, offline, sent };
}

test("signed interest follow-up describes the owned search and still requires explicit permission", async t => {
  const { db, send, question, buttons } = await setup(t);
  const interest = "Okay, do you have my interest registered? And you message me when it becomes available";
  const informal = "+2348019700081";
  const checks = ["Any update?", "Did you find anything?", "Abeg check am", "Pls check it again for me"];
  await send(informal, question);
  const before = await db.query("SELECT * FROM homes_search_subscriptions");
  for (const prompt of checks) {
    assert.match(await send(informal, prompt), /no published rentals.*Karsana/is, prompt);
  }
  assert.deepEqual(await db.query("SELECT * FROM homes_search_subscriptions"), before);
  assert.match(await send(informal, "Notify me about this one"), /Karsana.*Choose Notify me.*Alerts are still off/is);
  for (const prompt of ["Any update on my order?", "Notify me about this phone"]) {
    understood.set(prompt, null);
    assert.doesNotMatch(await send(informal, prompt), /Karsana|move in/i, prompt);
  }
  const phone = "+2348019700031";
  const disabled = "+2348019700033";
  const noConsent = async () => {
    assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE notification_consent OR status='active'"), []);
    assert.deepEqual(await db.query("SELECT participant_id FROM neo_notification_permissions WHERE scope_key='apartment_match_alerts' AND granted"), []);
  };
  assert.doesNotMatch(await send(phone, interest), /Karsana|move in|draft/i);
  await send(disabled, question);
  t.mock.timers.tick(52 * 60000);
  const original = await db.query("SELECT * FROM homes_search_subscriptions");
  for (const prompt of ["Can you check?"]) {
    const reply = await send(disabled, prompt);
    assert.match(reply, /no published rentals.*Karsana.*3,000,000/is);
    assert.doesNotMatch(reply, /shop|merchant|buyer chat/i);
  }
  assert.match(await send(disabled, "My activity"), /Karsana/i);
  const details = buttons.find(b => b.title === "Home search details");
  assert.ok(details);
  assert.match(await send(disabled, details.id, "interactive"), /Karsana.*3,000,000/is);
  assert.deepEqual(buttons.map(b => b.title), ["Back to activity", "Check now", "Nearby areas"]);
  const [, check, nearbyAction] = buttons;
  assert.ok(check && nearbyAction);
  assert.match(await send(disabled, check.id, "interactive"), /no published rentals.*Karsana/is);
  assert.match(await send(disabled, nearbyAction.id, "interactive"), /which nearby area/i);
  assert.doesNotMatch(await send(phone, check.id, "interactive"), /Karsana/i);
  await send(disabled, details.id, "interactive");
  t.mock.timers.tick(60000);
  assert.match(await send(disabled, "Please create an alert for this"), /Karsana.*unavailable.*check/is);
  assert.deepEqual(buttons.map(b => b.title), ["Edit search", "Nearby areas"]);
  assert.deepEqual(await db.query("SELECT * FROM homes_search_subscriptions"), original);
  await noConsent();
  await send(disabled, "Nearby areas");
  assert.match(await send(disabled, interest), /Karsana.*alerts.*unavailable/is);
  await send(phone, question);
  const searches = () => db.query("SELECT * FROM homes_search_subscriptions ORDER BY id");
  const draft = await searches();
  for (const status of ["Is my interest registered?", "Did you save my apartment search?", "Are you watching for me?"]) {
    const reply = await send(phone, status);
    assert.match(reply, /Karsana.*alerts are off/is);
    assert.doesNotMatch(reply, /move in|Flexible/i);
    assert.deepEqual(await searches(), draft);
  }
  await noConsent();
  await send(phone, "Nearby areas");
  assert.match(await send(phone, "Is there any area listed in abuja?"), /Karsana/i);
  assert.match(await send(phone, interest), /Karsana.*3,000,000.*Choose Notify me.*alerts are still off/is);
  await noConsent();
  assert.match(await send(phone, "Notify me"), /move in/i);
  assert.match(await send(phone, "Flexible"), /Allow alerts/i);
  await noConsent();
  const pending = await searches();
  assert.match(await send(phone, "Is my interest\nregistered?"), /alerts are off/is);
  assert.match(await send(phone, interest), /Reply “Allow alerts” to start the alerts.*still off/is);
  assert.deepEqual(await searches(), pending);
  assert.match(await send(phone, "Allow alerts"), /watching.*Karsana/is);
  assert.match(await send(phone, interest), /Karsana.*alerts are on/is);
  const active = await searches();
  assert.match(await send(phone, "Are you watching for me?"), /Karsana.*alerts are on/is);
  assert.deepEqual(await searches(), active);
  for (const scope of ["preferences", "purpose"]) {
    const until = new Date(Date.now() + 60000).toISOString();
    if (scope === "preferences") {
      await db.execute(`INSERT INTO neo_notification_preferences (participant_id, paused_until)
        SELECT id, $1 FROM users WHERE phone_number=$2
        ON CONFLICT (participant_id) DO UPDATE SET paused_until=EXCLUDED.paused_until`, [until, phone]);
    } else {
      await db.execute(`UPDATE neo_notification_permissions SET paused_until=$1 WHERE scope='purpose'
        AND scope_key='apartment_match_alerts' AND participant_id=(SELECT id FROM users WHERE phone_number=$2)`, [until, phone]);
    }
    for (const prompt of ["Are you watching for me?", interest]) {
      const reply = await send(phone, prompt);
      assert.match(reply, /Karsana.*alerts are paused/is);
    }
    assert.deepEqual(await searches(), active);
    t.mock.timers.tick(61000);
    assert.match(await send(phone, interest), /alerts are on/i);
  }
  await send(phone, details.id, "interactive");
  assert.deepEqual(buttons.map(b => b.title), ["Back to activity", "Check now", "Pause alerts"]);
  const pauseAction = buttons[2]!;
  assert.match(await send(phone, pauseAction.id, "interactive"), /paused.*saved/i);
  assert.match(await send(phone, pauseAction.id, "interactive"), /no longer current/i);
  await send(phone, "Pause my property alerts");
  assert.match(await send(phone, interest), /paused/i);
  const paused = await searches();
  assert.match(await send(phone, "Did you save my apartment search?"), /paused/i);
  assert.deepEqual(await searches(), paused);
  for (const [index, request] of [
    "Will you message me when one is available?",
    "Please notify me when it becomes available",
    "Okay, do you have my interest registered?\nAnd you message me when it becomes available",
  ].entries()) {
    const sender = "+234801970004" + index;
    await send(sender, question);
    assert.match(await send(sender, request), /Karsana.*Choose Notify me.*alerts are still off/is);
  }
  const taps = "+2348019700050";
  await send(taps, question);
  let options = buttons.slice();
  for (const title of ["Notify me", "Flexible"]) {
    const button = options.find(b => b.title === title);
    assert.ok(button);
    const prompt = await send(taps, button.id, "interactive");
    assert.match(prompt, title === "Notify me" ? /move in/i : /Allow alerts/i);
    options = buttons.slice();
    const before = await searches();
    for (let i = 0; i < 2; i++) assert.match(await send(taps, "Is my interest registered?"), /Karsana.*alerts are off/is);
    assert.deepEqual(await searches(), before);
  }
  const typed = "+2348019700051";
  await send(typed, question);
  await send(typed, "Notify me");
  assert.match(await send(typed, "Are you watching for me?"), /alerts are off/is);
  // Words for alerts while Neo waits for the move-in date show that question again.
  assert.match(await send(typed, "Alert me about it"), /Karsana.*move in.*still off/is);
  assert.match(await send(typed, "Flexible"), /Allow alerts/i);
  const later = "+2348019700035";
  await send(later, question);
  const nearby = buttons.find(b => b.title === "Nearby areas");
  assert.ok(nearby);
  assert.match(await send(later, nearby.id, "interactive"), /which nearby area/i);
  t.mock.timers.tick(3600000);
  assert.match(await send(later, interest), /Karsana.*Choose Notify me/is);
  // Another topic does not end it. The model knows which one they mean.
  await send(later, "I want to buy a phone");
  assert.match(await send(later, interest), /Karsana.*Choose Notify me/is);
  understood.set("Do you have my interest registered for the phone?", null);
  assert.doesNotMatch(await send(later, "Do you have my interest registered for the phone?"), /Karsana|move in/i);
  assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE status='active'"), []);
  for (const [index, stop] of ["STOP", "Stop apartment alerts"].entries()) {
    const owner = "+234801970006" + index;
    await send(owner, question);
    await send(owner, "Notify me");
    await send(owner, "Flexible");
    assert.match(await send(owner, "Allow alerts"), /watching.*Karsana/is);
    await send(owner, stop);
    await send(owner, "Any updates on the apartment?");
    const saved = await searches();
    for (const prompt of ["Are you watching for me?", interest]) {
      assert.match(await send(owner, prompt), /Karsana.*alerts are off/is);
    }
    assert.deepEqual(await searches(), saved);
  }
  const repeated = "+2348019700070";
  await send(repeated, question);
  for (let i = 0; i < 16; i++) {
    assert.match(await send(repeated, "Are you watching for me?"), /Karsana.*alerts are off/is);
  }
  const editing = "+2348019700098";
  await send(editing, question);
  assert.match(await send(editing, "Notify me"), /move in/i);
  assert.match(await send(editing, "Change my apartment budget to ₦3,500,000 a year."), /Confirm change/i);
  assert.match(await send(editing, "Confirm change"), /updated.*Karsana.*3,500,000/is);
  await send(editing, "Notify me");
  assert.match(await send(editing, "Flexible"), /3,500,000.*Allow alerts/is);
  assert.match(await send(editing, "Is my interest registered?"), /alerts are off/is);
  const activityOwner = "+2348019700071";
  await send(activityOwner, question);
  await send(activityOwner, "Home search details");
  assert.match(await send(activityOwner, "Set up alerts for this please"), /Karsana.*Choose Notify me/is);
  await send(activityOwner, "Notify me");
  assert.match(await send(activityOwner, "Flexible"), /Allow alerts/i);
  assert.match(await send(activityOwner, "Is my interest registered?"), /alerts are off/is);
  assert.doesNotMatch(await send("+2348019700072", details.id, "interactive"), /Karsana/i);
  assert.doesNotMatch(await send("+2348019700072", "Please create an alert for this"), /Karsana|move in/i);
  const changed = "+2348019700073";
  await send(changed, question);
  await send(changed, details.id, "interactive");
  t.mock.timers.tick(1000);
  await db.execute(`UPDATE homes_search_subscriptions SET updated_at=$1, area_label='Wuse'
    WHERE participant_id IN (SELECT id FROM homes_participants WHERE canonical_phone=$2)`, [new Date().toISOString(), changed]);
  assert.doesNotMatch(await send(changed, "Please create an alert for this"), /move in|alerts are on/i);
  const controls = "+2348019700074";
  await send(controls, question);
  await send(controls, details.id, "interactive");
  const old = buttons[1]!;
  const subscription = await db.queryOne<{id:string}>(`SELECT s.id FROM homes_search_subscriptions s
    JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1`, [controls]);
  assert.ok(subscription);
  await db.execute("UPDATE homes_search_subscriptions SET version=version+1 WHERE id=$1", [subscription.id]);
  assert.match(await send(controls, old.id, "interactive"), /no longer current/i);
  await send(controls, details.id, "interactive");
  const fresh = buttons[1]!;
  await db.execute(`INSERT INTO homes_search_subscriptions(id,tenant_id,participant_id,conversation_identity,source_route_id,
    source_event_id,status,apartment_type,area_label,created_at,updated_at,commerce_watch_step)
    SELECT $1,tenant_id,participant_id,conversation_identity,source_route_id,$1,'paused',apartment_type,area_label,created_at,updated_at,'watching'
    FROM homes_search_subscriptions WHERE id=$2`, [randomUUID(), subscription.id]);
  await send(controls, details.id, "interactive");
  assert.deepEqual(buttons.map(b => b.title), ["Back to activity"]);
  assert.match(await send(controls, fresh.id, "interactive"), /more than one/i);
  await db.execute("UPDATE homes_search_subscriptions SET expires_at=$1 WHERE id=$2", [new Date().toISOString(), subscription.id]);
  assert.match(await send(controls, fresh.id, "interactive"), /no longer current/i);
});

test("typed rentals respect refusals, rent periods and explicit draft replacement", async t => {
  const { db, send, question, buttons } = await setup(t);
  const renter = "+2348019700511";
  const request = "I need a 2 bedroom apartment in Jabi, budget ₦3,000,000 per year";
  const savedRows = () => db.query("SELECT * FROM homes_search_subscriptions ORDER BY id");
  for (const suffix of ["Do not save it.", "Don’t save this search.", "Without saving it.", "I don’t want you to save it.", "Do not ever save it.", "I don’t want this saved."]) {
    assert.match(await send(renter, request + ". " + suffix), /Jabi.*nothing was saved/is);
    assert.deepEqual(await savedRows(), []);
  }
  for (const period of ["per week", "a week", "for 6 months", "for six months", "per month", "/6 months", "per wk", "for half a year", "(6 months)"]) {
    // The amount is shown for a year and needs a yes, whatever the planner made of the period.
    assert.match(await send(renter, request.replace("per year", period)), /Should I look for this: .*₦3,000,000 a year\?$/, period);
    assert.deepEqual(await savedRows(), []);
  }
  assert.match(await send(renter, question + " I can wait for 6 months."), /Jabi.*Should I look for this: one-bedroom apartment, Karsana, up to ₦3,000,000/is);
  await send(renter, "Yes");
  const oldDraft = await savedRows();
  assert.equal(oldDraft.length, 1);
  assert.match(await send(renter, request + ". Do not save it."), /nothing was saved/i);
  assert.match(await send(renter, request.replace("per year", "for 6 months")), /Should I look for this: .* a year\?/i);
  assert.match(await send(renter, request), /Jabi.*replace.*Karsana/is);
  const oldChoice = buttons.find(b => b.title === "Replace search")!;
  assert.ok(oldChoice);
  assert.match(await send(renter, "Keep search"), /kept.*Karsana/i);
  assert.match(await send(renter, request), /replace/i);
  assert.match(await send(renter, oldChoice.id, "interactive"), /no longer current/i);
  await send(renter, request);
  t.mock.timers.tick(16 * 60_000);
  assert.match(await send(renter, "Replace search"), /no longer current/i);
  await send(renter, request);
  assert.match(await send(renter, "Please create an alert for this."), /which home search/i);
  await send(renter, request);
  await send(renter, "Maybe");
  assert.match(await send(renter, "Replace search"), /no longer current/i);
  assert.deepEqual(await savedRows(), oldDraft);
  await send(renter, request);
  await db.execute("UPDATE homes_search_subscriptions SET version=version+1");
  assert.match(await send(renter, "Replace search"), /no longer current/i);
  assert.deepEqual(await db.query("SELECT area_label FROM homes_search_subscriptions"), [{ area_label: "Karsana" }]);
  await send(renter, request);
  const replace = buttons.find(b => b.title === "Replace search")!;
  assert.match(await send(renter, replace.id, "interactive"), /Jabi/i);
  assert.deepEqual(await db.query(`SELECT area_label, status, notification_consent FROM homes_search_subscriptions
    WHERE participant_id IN (SELECT id FROM homes_participants WHERE canonical_phone=$1)`, [renter]),
    [{ area_label: "Jabi", status: "draft", notification_consent: false }]);
  const jabi = await savedRows();
  await send(renter, question);
  const refused = buttons.find(b => b.title === "Replace search")!;
  // The planner hears the wish, and the message gets an ordinary answer.
  understood.set("Do not save this.", { purpose: "answer", extractedEntities: { saveHome: "no" } });
  await send(renter, "Do not save this.");
  assert.match(await send(renter, refused.id, "interactive"), /no longer current/i);
  assert.deepEqual(await savedRows(), jabi);
  await send(renter, question);
  assert.match(await send(renter, "Replace search"), /Karsana/i);
  assert.notDeepEqual(await savedRows(), jabi);
  assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions WHERE notification_consent OR status='active'"), []);
});

test("a saved area changes only after an explicit answer, and alerts stay as they were", async t => {
  const { db, send, question, buttons } = await setup(t);
  const saved = (phone: string) => db.queryOne(`SELECT s.area_label AS area, s.apartment_type AS home, (s.max_rent_minor_units / 100)::int AS rent, s.preferences AS wish, s.status, s.notification_consent AS consent
    FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1`, [phone]);
  const tap = (phone: string, title: string) => { const choice = buttons.find(b => b.title === title); assert.ok(choice, title); return send(phone, choice.id, "interactive"); };
  const karsana = { area: "Karsana", home: "one-bedroom apartment", rent: 3_000_000, wish: "an estate", status: "draft", consent: false };
  const draft = "+2348019700601";
  await send(draft, question);
  assert.deepEqual(await saved(draft), karsana);
  for (const correction of ["Change the area to Lekki", "Please change my apartment area to Lekki", "Actually in Lekki", "I meant Lekki"]) {
    assert.match(await send(draft, correction), /apartment in Lekki, up to ₦3,000,000 a year, preferably an estate.*from Karsana to this one.*Nothing has changed yet/is, correction);
    assert.deepEqual(buttons.map(b => b.title), ["Confirm change", "Keep old search"]);
    assert.deepEqual(await saved(draft), karsana);
  }
  const first = buttons.find(b => b.title === "Confirm change")!;
  assert.match(await tap(draft, "Keep old search"), /kept your search.*Karsana/is);
  assert.match(await send(draft, first.id, "interactive"), /no longer current/i);
  // What Neo cannot use is named, and nothing is saved.
  const means = (text: string, location: string, more = {}) => understood.set(text, { purpose: "change_home", extractedEntities: { ...(location ? { location } : {}), ...more } });
  means("Change the area", ""); means("Change the area to 12 Allen Avenue Ikeja", "12 Allen Avenue Ikeja"); means("Change the area to Lekki, must have a borehole", "Lekki", { otherWishes: "a borehole" });
  means("Change the area to Lekki and make it a 2 bedroom flat", "Lekki", { size: "2 bedroom flat" }); means("Make it Lekki, I move in next month", "Lekki", { otherWishes: "moving in next month" });
  means("Yaba or Surulere will do", "Yaba or Surulere");
  for (const [message, reply] of [["Yaba or Surulere will do", /one area at a time.*nothing has changed/is], ["Change the area", /what should I change: the area.*nothing has changed/is], ["Change the area to 12 Allen Avenue Ikeja", /can’t search by exact address.*nothing has changed/is],
    ["Change the area to Lekki, must have a borehole", /apartment in Lekki.*left the rest out.*nothing has changed/is], ["Change the area to Lekki and make it a 2 bedroom flat", /2 bedroom flat in Lekki.*nothing has changed/is],
    ["Make it Lekki, I move in next month", /apartment in Lekki.*left the rest out.*nothing has changed/is]] as const) {
    assert.match(await send(draft, message), reply, message);
    assert.deepEqual(await saved(draft), karsana);
    await send(draft, "Keep old search");
  }
  assert.match(await send(draft, "Change the area to Karsana"), /has that already.*nothing changed/is);
  await send(draft, "Change the area to Lekki");
  t.mock.timers.tick(16 * 60_000);
  assert.match(await send(draft, "Confirm change"), /no longer current/i);
  // Follow-ups stay with the changed search.
  await send(draft, "Change the area to Lekki");
  assert.match(await tap(draft, "Confirm change"), /updated your search.*Lekki.*no alerts are active/is);
  assert.deepEqual(await saved(draft), { ...karsana, area: "Lekki" });
  assert.match(await send(draft, "Is my interest registered?"), /Lekki.*alerts are off/is);
  assert.match(await send(draft, "Change my budget to ₦4m per year"), /Lekki, up to ₦4,000,000.*Confirm change/is);
  await send(draft, "Confirm change");
  assert.match(await send(draft, "Any update?"), /Lekki, up to ₦4,000,000/i);
  // What is not about the home leaves it alone, and the home can still be changed after another subject.
  await send(draft, "Tecno 12");
  for (const other of ["Change my search to a phone in Wuse", "I meant Nike"]) {
    understood.set(other, null);
    assert.doesNotMatch(await send(draft, other), /Lekki|Confirm change/i, other);
  }
  assert.match(await send(draft, "Change my apartment area to Wuse 2"), /apartment in Wuse 2.*from Lekki/is);
  // A question asked about the old search cannot start alerts for the new one.
  await send(draft, "Keep old search"); await send(draft, "Notify me"); await send(draft, "Flexible");
  const allow = buttons.find(b => b.title === "Allow alerts")!;
  await send(draft, "Change the area to Karsana");
  const mine = buttons.find(b => b.title === "Confirm change")!;
  assert.doesNotMatch(await send("+2348019700602", mine.id, "interactive"), /Karsana|Lekki/i);
  await send(draft, mine.id, "interactive");
  assert.match(await send(draft, allow.id, "interactive"), /no longer current/i);
  assert.deepEqual(await saved(draft), { ...karsana, rent: 4_000_000 });
  assert.deepEqual(await db.query("SELECT participant_id FROM neo_notification_permissions WHERE scope_key='apartment_match_alerts' AND granted"), []);
  // Changing the rent during an alert review also ends that review, and a typed answer works. So does a change after “Edit search”.
  const reviewed = "+2348019700604";
  for (const message of [question, "Notify me", "Flexible", "Change my budget to ₦4m per year"]) await send(reviewed, message);
  assert.match(await send(reviewed, "Confirm change"), /updated your search.*₦4,000,000.*no alerts are active/is);
  assert.deepEqual(buttons.map(b => b.title), ["Notify me", "Edit search", "Nearby areas"]);
  await send(reviewed, "Notify me"); assert.match(await send(reviewed, "Flexible"), /₦4,000,000.*allow alerts/is);
  for (const answer of ["Keep old search", "Confirm change"]) for (const edit of ["Change the area to Lekki", "Change my apartment area to Wuse 2"]) {
    const before = await saved(reviewed);
    await tap(reviewed, "Edit search");
    assert.match(await send(reviewed, edit), /Confirm change/i, edit);
    assert.deepEqual(await saved(reviewed), before);
    assert.match(await send(reviewed, answer), answer === "Confirm change" ? /updated your search/i : /kept your search/i);
    assert.deepEqual(await saved(reviewed), { ...before, ...(answer === "Confirm change" ? { area: edit.split(" to ")[1] } : {}) });
  }
  // A budget for something else is not the rent, even while “Edit search” waits for details.
  await tap(reviewed, "Edit search"); await send(reviewed, "I want to buy an iPhone 13");
  understood.set("Change my budget to ₦200k", null);
  assert.doesNotMatch(await send(reviewed, "Change my budget to ₦200k"), /₦200,000|Confirm change/i);
  // The home can be changed while Neo waits for the move-in date. The steps towards alerts then start again.
  await send(reviewed, "Any updates on the apartment?");
  assert.match(await send(reviewed, "Notify me about it"), /Choose Notify me/i);
  assert.match(await send(reviewed, "Notify me"), /when would you like to move in/i);
  await send(reviewed, "Change my budget to ₦5m per year");
  assert.match(await send(reviewed, "Confirm change"), /updated your search.*₦5,000,000/is);
  await send(reviewed, "Notify me");
  assert.match(await tap(reviewed, "Flexible"), /₦5,000,000.*allow alerts/is);
  // An active search keeps its consent and alerts. A paused one stays paused.
  const active = "+2348019700603";
  for (const message of [question, "Notify me", "Flexible", "Allow alerts"]) await send(active, message);
  const watching = { ...karsana, status: "active", consent: true };
  assert.deepEqual(await saved(active), watching);
  await send(active, "Change the area to Lekki");
  assert.deepEqual(await saved(active), watching);
  assert.match(await tap(active, "Confirm change"), /alerts now follow this search/i);
  assert.deepEqual(await saved(active), { ...watching, area: "Lekki" });
  assert.match(await send(active, "Are you watching for me?"), /Lekki.*alerts are on/is);
  await send(active, "Pause my property alerts"); await send(active, "Change the area to Wuse 2");
  assert.match(await tap(active, "Confirm change"), /alerts remain paused/i);
  assert.deepEqual(await saved(active), { ...watching, area: "Wuse 2", status: "paused" });
  // Without alert delivery the change still works, and alerts are not offered.
  const disabled = "+2348019700033";
  await send(disabled, question); await send(disabled, "Change the area to Lekki");
  await tap(disabled, "Confirm change");
  assert.deepEqual([await saved(disabled), buttons.map(b => b.title)], [{ ...karsana, area: "Lekki" }, ["Edit search", "Nearby areas"]]);
});

test("an area change never answers an old button, and never leaves alerts on without delivery", async t => {
  const { db, send, question, buttons, offline } = await setup(t);
  const saved = (phone: string) => db.queryOne<{ version: number }>(`SELECT s.area_label AS area, s.status, s.notification_consent AS consent, s.version::int AS version
    FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1`, [phone]);
  const ask = async (phone: string, area: string) => {
    await send(phone, "Change my apartment area to " + area);
    return ["Confirm change", "Keep old search"].map(title => buttons.find(b => b.title === title)!.id) as [string, string];
  };
  const stale = async (phone: string, ids: string[], why: string) => {
    const before = await saved(phone);
    for (const id of ids) assert.match(await send(phone, id, "interactive"), /no longer current/i, why);
    assert.deepEqual(await saved(phone), before, why);
  };
  for (const [phone, status, steps] of [["+2348019700611", "draft", []], ["+2348019700612", "active", ["Notify me", "Flexible", "Allow alerts"]],
    ["+2348019700613", "paused", ["Notify me", "Flexible", "Allow alerts", "Pause my property alerts"]]] as const) {
    for (const message of [question, ...steps]) await send(phone, message);
    const before = await saved(phone);
    assert.partialDeepStrictEqual(before, { area: "Karsana", status, consent: status !== "draft" });
    const expired = await ask(phone, "Lekki");
    t.mock.timers.tick(16 * 60_000);
    await stale(phone, expired, status + ": expired");
    const replaced = await ask(phone, "Lekki"), current = await ask(phone, "Gwarinpa");
    await stale(phone, replaced, status + ": replaced by a newer request");
    await send(phone, current[1], "interactive");
    await stale(phone, current, status + ": already kept");
    const confirmed = await ask(phone, "Gwarinpa");
    assert.deepEqual(await saved(phone), before);
    await send(phone, confirmed[0], "interactive");
    assert.partialDeepStrictEqual(await saved(phone), { area: "Gwarinpa", status, consent: status !== "draft" });
    await stale(phone, confirmed, status + ": already confirmed");
    const overtaken = await ask(phone, "Lekki");
    await db.execute("UPDATE homes_search_subscriptions SET version=version+1 WHERE participant_id=(SELECT id FROM homes_participants WHERE canonical_phone=$1)", [phone]);
    await stale(phone, overtaken, status + ": the search changed elsewhere");
  }
  // Delivery or permission that is gone when the customer confirms pauses the alerts, and the reply says so.
  for (const [phone, lose] of [["+2348019700614", async (phone: string) => void offline.add(phone)],
    ["+2348019700615", async () => void await db.execute("UPDATE neo_notification_permissions SET granted=false WHERE scope_key='apartment_match_alerts'")]] as const) {
    for (const message of [question, "Notify me", "Flexible", "Allow alerts"]) await send(phone, message);
    assert.partialDeepStrictEqual(await saved(phone), { area: "Karsana", status: "active" });
    const [confirm] = await ask(phone, "Lekki");
    await lose(phone);
    assert.match(await send(phone, confirm, "interactive"), /updated your search.*Lekki.*alerts are now paused/is);
    assert.partialDeepStrictEqual(await saved(phone), { area: "Lekki", status: "paused" });
  }
});

test("a bare yes or no right after Neo asks to change or replace a saved search is the answer", async t => {
  const { db, send, question } = await setup(t), phone = "+2348019700609";
  const areas = async () => (await db.query<{ area: string }>("SELECT s.area_label AS area FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1", [phone])).map(s => s.area);
  await send(phone, question);
  const replace = "I need a 2 bedroom flat in Jabi for ₦5m per year";
  for (const [request, answer, reply, area] of [
    ["Change the area to Lekki", "No", /kept your search as it was.*Karsana/is, "Karsana"], ["Change the area to Lekki", "Yes please", /updated your search.*Lekki/is, "Lekki"],
    [replace, "no", /kept your Lekki search/i, "Lekki"], [replace, "Yes", /2 bedroom flat in Jabi/i, "Jabi"]] as const) {
    assert.match(await send(phone, request), /Nothing has changed yet|Replace your Lekki search/i, request);
    assert.match(await send(phone, answer), reply, request + " / " + answer);
    assert.deepEqual(await areas(), [area]);
  }
  // After another topic, a yes is not for the old question. The planner reads it.
  for (const request of ["Change the area to Wuse", "I need a 3 bedroom flat in Gwarinpa for ₦6m per year"]) {
    await send(phone, request); await send(phone, "How do I boil rice?");
    assert.doesNotMatch(await send(phone, "yes"), /Wuse|Gwarinpa|updated your search|no longer current/i);
    assert.deepEqual(await areas(), ["Jabi"]);
  }
  // The same holds for a home that is not saved yet.
  const other = "+2348019700608";
  understood.set("Near my office would suit", { purpose: "start_home", extractedEntities: { location: "Ikeja", size: "two bedroom", maximumPriceNaira: 1_000_000 } });
  assert.match(await send(other, "Near my office would suit"), /Should I look for this: two bedroom, Ikeja/);
  await send(other, "How do I boil rice?");
  assert.doesNotMatch(await send(other, "yes"), /Ikeja/);
  await send(other, "Near my office would suit");
  assert.match(await send(other, "yes"), /two bedroom in Ikeja/);
});

/** Sends typed messages that may quote one of Neo's, and checks that a refusal leaves the search and its open questions alone. */
async function quoting(t: TestContext, options?: { queued: boolean }) {
  const kit = await setup(t, options), { db, send, sent } = kit;
  const state = (phone: string) => db.queryOne(`SELECT s.area_label AS area, (s.max_rent_minor_units/100)::int AS rent, s.status, s.notification_consent AS consent, s.version::int AS version, s.commerce_watch_step AS step,
      (SELECT string_agg(c.id, ',' ORDER BY c.id) FROM platform_pending_confirmations c WHERE c.subject_id=s.id AND c.status='awaiting_confirmation') AS open
    FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id WHERE p.canonical_phone=$1`, [phone]);
  const say = async (phone: string, text: string, quote?: string) => ({ reply: await send(phone, text, "text", quote), id: sent.at(-1)! });
  const refused = async (phone: string, text: string, quote: string, reply: RegExp) => {
    const before = await state(phone);
    assert.match((await say(phone, text, quote)).reply, reply, text);
    assert.deepEqual(await state(phone), before, text);
  };
  return { ...kit, state, say, refused };
}

test("a typed answer or change never applies to a search the quoted message does not show", async t => {
  const { db, send, question, buttons, sent, state, say, refused } = await quoting(t);
  const home = "+2348019700621";
  const karsana = await say(home, question);
  // Two reviews of the same kind: only the one that is still open can be answered, by its own message.
  for (const [older, newer, answers, done, quoteIt] of [
    ["Change my apartment budget to ₦2.5m", "Change my apartment budget to ₦2m", ["Keep old search", "Confirm change"], { area: "Karsana", rent: 2_000_000 }, true],
    ["Change the area to Lekki", "Change the area to Wuse", ["Keep old search", "Confirm change"], { area: "Wuse", rent: 2_000_000 }, false],
    ["I need a 2 bedroom flat in Jabi for ₦5m per year", "I need a 3 bedroom flat in Gwarinpa for ₦6m per year", ["Keep search", "Replace search"], { area: "Gwarinpa", rent: 6_000_000 }, false],
  ] as const) {
    const old = await say(home, older), open = await say(home, newer), shown = buttons.map(b => b.title);
    for (const answer of answers) {
      await refused(home, answer, old.id, /doesn’t show the open question, so nothing changed/i);
      assert.deepEqual(buttons.map(b => b.title), shown);
      await refused(home, answer, karsana.id, /nothing changed/i);
      await refused(home, answer, randomUUID(), /nothing changed/i);
    }
    // After a refusal the open question still takes a reply to its own message, or an answer that quotes nothing.
    await say(home, answers[1], quoteIt ? open.id : undefined);
    assert.partialDeepStrictEqual(await state(home), done, newer);
  }
  await say(home, "I need a 2 bedroom flat in Jabi for ₦5m per year"); const preview = sent.at(-1)!;
  await say(home, "Tecno 12");
  await refused(home, "Keep search", randomUUID(), /nothing changed/i);
  assert.match((await say(home, "Keep search", preview)).reply, /kept your Gwarinpa search/i);
  // A change that quotes the replaced search is not offered for the new one. One that quotes the current search is, whatever was said in between.
  for (const change of ["Change my apartment budget to ₦2.5m", "Change my budget to ₦2.5m per year", "Change the area to Lekki", "Change my apartment area to Lekki"])
    await refused(home, change, karsana.id, /which home search.*nothing changed.*3 bedroom flat in Gwarinpa\./is);
  const current = await say(home, "Any update?");
  const phone = await say(home, "I want to buy an iPhone 13");
  understood.set("Change my budget to ₦200k", null);
  await refused(home, "Change my budget to ₦200k", phone.id, /^(?!.*(?:apartment|Gwarinpa|rent)).*$/is);
  assert.match((await say(home, "Change the area to Lekki", current.id)).reply, /flat in Lekki.*from Gwarinpa to this one/is);
  // A button and an answer without a quote work as before.
  assert.match(await send(home, buttons.find(b => b.title === "Confirm change")!.id, "interactive", current.id), /updated your search.*Lekki/is);
  await say(home, "Change my apartment budget to ₦4m"); await say(home, "Confirm change");
  assert.partialDeepStrictEqual(await state(home), { area: "Lekki", rent: 4_000_000 });
  // Permission for alerts is given only for the search the message shows.
  const alerts = "+2348019700622";
  await say(alerts, question); await say(alerts, "Notify me"); const first = await say(alerts, "Flexible");
  await say(alerts, "Change the area to Lekki"); await say(alerts, "Confirm change"); await say(alerts, "Notify me"); const second = await say(alerts, "Flexible");
  await refused(alerts, "Allow alerts", first.id, /nothing changed.*Lekki.*allow apartment alerts/is);
  assert.deepEqual(await db.query("SELECT 1 FROM neo_notification_permissions WHERE granted"), []);
  await say(alerts, "Allow alerts", second.id);
  assert.partialDeepStrictEqual(await state(alerts), { area: "Lekki", status: "active", consent: true });
  // Nobody can point at a message from another chat.
  await say(home, "Change my apartment budget to ₦3m"); const theirs = sent.at(-1)!;
  await say(alerts, "Change my apartment budget to ₦2m");
  await refused(alerts, "Confirm change", theirs, /nothing changed/i);
});

test("the same words in an older question never answer the newer one", async t => {
  const { db, question, buttons, state, say, refused } = await quoting(t);
  const older = /doesn’t show the open question, so nothing changed/i;
  const phone = "+2348019700623";
  await say(phone, question);
  for (const [ask, between, answer, done] of [
    ["Change my apartment budget to ₦2.5m", "Change my apartment budget to ₦2m", "Confirm change", { rent: 2_500_000 }],
    ["Change the area to Lekki", "Keep old search", "Confirm change", { area: "Lekki" }],
    ["I need a 2 bedroom flat in Jabi for ₦5m per year", "Keep search", "Replace search", { area: "Jabi" }],
  ] as const) {
    const first = await say(phone, ask); await say(phone, between); const second = await say(phone, ask);
    assert.equal(second.reply, first.reply);
    await refused(phone, answer, first.id, older);
    await say(phone, answer, second.id);
    assert.partialDeepStrictEqual(await state(phone), done);
  }
  // Permission: the first question was closed or ran out, then Neo asked the same again.
  for (const [n, close] of [["+2348019700624", "Pause my property alerts"], ["+2348019700625", undefined]] as const) {
    await say(n, question); await say(n, "Notify me"); const first = await say(n, "Flexible");
    if (close) await say(n, close);
    else {
      t.mock.timers.tick(16 * 60_000);
      await refused(n, "Allow alerts", first.id, /no longer current/i);
      await db.execute("UPDATE homes_search_subscriptions SET commerce_watch_step='results' WHERE commerce_watch_step='review'");
    }
    await say(n, "Notify me"); const second = await say(n, "Flexible");
    assert.equal(second.reply, first.reply);
    await refused(n, "Allow alerts", first.id, older);
    assert.deepEqual(buttons.map(b => b.title), ["Allow alerts", "Edit search", "Cancel watch"]);
    assert.partialDeepStrictEqual(await state(n), { status: "draft", consent: false });
    // The refusal shows the open question, so a reply to it counts.
    const again = await say(n, "Confirm watch");
    await say(n, "Allow alerts", again.id);
    assert.partialDeepStrictEqual(await state(n), { status: "active", consent: true });
  }
});

test("a command that quotes an older home message never stops, resumes or moves the current search", async t => {
  const { db, question, state, say, refused } = await quoting(t);
  const which = /which home search do you mean.*nothing changed.*flat in Jabi/is;
  const commands = ["Cancel property watch", "Stop looking for the apartment", "Stop monitoring the apartment", "Pause apartment alerts", "Resume apartment alerts",
    "Notify me", "Cancel watch", "Edit search", "Flexible"];
  const phone = "+2348019700626";
  const karsana = await say(phone, question);
  await say(phone, "I need a 2 bedroom flat in Jabi for ₦5m per year"); await say(phone, "Replace search");
  const all = async (quote = karsana.id, expected = commands) => { for (const text of expected) await refused(phone, text, quote, which); };
  await all();
  await say(phone, "Notify me"); await all();
  await say(phone, "Flexible"); await all();
  const active = await say(phone, "Allow alerts"); assert.partialDeepStrictEqual(await state(phone), { status: "active" });
  await all(); await all(randomUUID(), commands.slice(0, 6));
  // Messages that show the current search, and commands without a quote, work.
  const paused = await say(phone, "Pause apartment alerts", active.id); assert.partialDeepStrictEqual(await state(phone), { status: "paused" });
  await all(); await all(active.id, ["Cancel property watch", "Resume apartment alerts", "Notify me"]);
  const resumed = await say(phone, "Resume apartment alerts", paused.id); assert.partialDeepStrictEqual(await state(phone), { status: "active" });
  await say(phone, "Pause apartment alerts"); await say(phone, "Notify me"); assert.partialDeepStrictEqual(await state(phone), { status: "active" });
  await refused(phone, "Cancel property watch", resumed.id, which);
  // A refusal names the current search, so a reply to it counts.
  const refusal = await say(phone, "Cancel property watch", karsana.id);
  assert.match((await say(phone, "Cancel property watch", refusal.id)).reply, /stopped looking/i);
  assert.partialDeepStrictEqual(await state(phone), { status: "deleted" });
  // STOP is immediate whatever it quotes.
  for (const [n, quote] of [["+2348019700627", 0], ["+2348019700628", 1], ["+2348019700629", 2]] as const) {
    const first = await say(n, question); await say(n, "Notify me"); await say(n, "Flexible"); await say(n, "Allow alerts");
    assert.partialDeepStrictEqual(await state(n), { status: "active" });
    await say(n, "STOP", [undefined, first.id, randomUUID()][quote]);
    assert.deepEqual(await db.query(`SELECT opted_out FROM neo_notification_preferences p JOIN users u ON u.id=p.participant_id WHERE u.phone_number=$1`, [n]), [{ opted_out: true }]);
  }
  // A preview of another area or home shows its question, never the saved search.
  const previews = "+2348019700632";
  await say(previews, question);
  for (const [ask, keep] of [["Change the area to Lekki", "Keep old search"], ["I need a 2 bedroom flat in Jabi for ₦5m per year", "Keep search"]] as const) {
    const preview = await say(previews, ask);
    const notShown = /which home search do you mean.*nothing changed.*Karsana/is;
    for (const text of ["Cancel property watch", "Notify me"]) await refused(previews, text, preview.id, notShown);
    await say(previews, keep, preview.id);
    for (const text of ["Cancel property watch", "Notify me"]) await refused(previews, text, preview.id, notShown);
  }
  const expired = await say(previews, "Confirm change");
  assert.match(expired.reply, /no longer current/i);
  await refused(previews, "Cancel property watch", expired.id, /which home search/i);
  // A quoted message about something else keeps its own subject.
  const other = "+2348019700630";
  await say(other, question); const shopping = await say(other, "I want to buy an iPhone 13");
  understood.set("Change my budget to ₦200k", null);
  for (const text of ["Change my budget to ₦200k"])
    await refused(other, text, shopping.id, /^(?!.*(?:Karsana|move in|rent limit)).*$/is);
});

test("a quote counts only for what the delivered message showed, and the link is erased with the chat", async t => {
  const { db, question, sent, state, say, refused } = await quoting(t, { queued: true });
  const phone = "+2348019700631";
  await say(phone, question);
  // WhatsApp rejects the buttons, so the customer gets a text copy on the same record.
  const marks = () => db.query<{ body: string; parsed_intent: string | null }>("SELECT body, parsed_intent FROM message_events WHERE provider_message_id=$1", [sent.at(-1)]);
  const asked = await say(phone, "Change my apartment budget to ₦2.5m");
  const [copy] = await marks();
  assert.match(copy!.body, /couldn't show tap options here.*Confirm change/is);
  assert.match(copy!.parsed_intent!, /^question:[\w-]+$/);
  // A copy that no longer shows the question cannot answer it.
  await db.execute("UPDATE message_events SET body='Something went wrong. Please try again.' WHERE provider_message_id=$1", [asked.id]);
  await refused(phone, "Confirm change", asked.id, /open question, so nothing changed/i);
  for (const text of ["Cancel property watch", "Notify me", "Change my budget to ₦2m"])
    await refused(phone, text, asked.id, /which home search/i);
  await db.execute("UPDATE message_events SET body=$2 WHERE provider_message_id=$1", [asked.id, copy!.body]);
  // Another marker in the same column does not hide ours.
  await db.execute("UPDATE message_events SET parsed_intent='readable_reply '||parsed_intent WHERE provider_message_id=$1", [asked.id]);
  await say(phone, "Confirm change", asked.id);
  assert.partialDeepStrictEqual(await state(phone), { rent: 2_500_000 });
  const user = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1", [phone]);
  // The same erasure a deletion request runs.
  const chats = privacyFulfilmentRegistry.find(handler => handler.category === "conversation_records")!;
  await chats.execute(db, { subject: { requestId: randomUUID(), userId: user!.id, phoneNumber: phone }, now: new Date().toISOString(),
    task: { subjectReference: `user:${user!.id}`, evidence: {} } } as Parameters<typeof chats.execute>[1]);
  assert.deepEqual(await db.query("SELECT id FROM message_events WHERE parsed_intent LIKE '%home:%' OR parsed_intent LIKE '%question:%'"), []);
});

test("an independent reminder can interrupt a rental preview without confirming either one", async t => {
  const { db, send, question, buttons } = await setup(t);
  const phone = "+2348019700512";
  await send(phone, question);
  await send(phone, "I need a 2 bedroom apartment in Jabi, budget ₦3,000,000 per year");
  const home = buttons.find(b => b.title === "Replace search")!;
  assert.ok(home);
  await send(phone, "Remind me to call mum at 5pm");
  const reminder = buttons.find(b => b.title === "Confirm reminder")!;
  assert.ok(reminder);
  const reviews = () => db.query("SELECT domain FROM platform_pending_confirmations WHERE status='awaiting_confirmation' ORDER BY domain");
  await send(phone, "Maybe");
  for (const reply of ["Yes", "ok", "confirm", "go ahead", "no"]) await send(phone, reply);
  assert.deepEqual(await reviews(), [{ domain: "homes" }, { domain: "reminder-chat" }]);
  assert.deepEqual(await db.query("SELECT area_label FROM homes_search_subscriptions"), [{ area_label: "Karsana" }]);
  assert.deepEqual(await db.query("SELECT task_id FROM neo_reminders"), []);
  await send(phone, reminder.id, "interactive");
  assert.deepEqual(await reviews(), [{ domain: "homes" }]);
  assert.match(await send(phone, home.id, "interactive"), /Jabi/i);
  assert.equal((await db.query("SELECT task_id FROM neo_reminders")).length, 1);
  assert.deepEqual(await db.query("SELECT area_label, notification_consent FROM homes_search_subscriptions"),
    [{ area_label: "Jabi", notification_consent: false }]);
});

test("reminder menus allow explicit rent reviews without approving ambiguous or stale replies", async t => {
  const { db, send, question, buttons } = await setup(t);
  const phone = "+2348019700513";
  const ask = "Change my apartment budget to ₦3.5m";
  const rent = async () => Number((await db.queryOne<{ amount: string }>(
    "SELECT max_rent_minor_units AS amount FROM homes_search_subscriptions"))!.amount);
  await send(phone, question);
  await send(phone, "Remind me tomorrow at 4pm to pay rent");
  const reminder = buttons.find(b => b.title === "Confirm reminder")!;
  assert.ok(reminder);
  assert.match(await send(phone, ask), /Confirm change/i);
  await send(phone, reminder.id, "interactive");
  assert.match(await send(phone, "Show my reminders"), /pay rent/i);
  const saved = await db.query("SELECT * FROM neo_reminders");
  assert.equal(saved.length, 1);
  assert.match(await send(phone, ask), /Confirm change/i);
  const old = buttons.find(b => b.title === "Confirm change")!;
  assert.ok(old);
  await send(phone, "Keep old search");
  assert.match(await send(phone, "Reminder 1"), /pay rent/i);
  assert.match(await send(phone, ask), /Confirm change/i);
  const current = buttons.find(b => b.title === "Confirm change")!;
  // A yes counts only right after the question about the rent. Here Neo's last message was about the reminder.
  assert.match(await send(phone, "Show my reminders"), /pay rent/i);
  await send(phone, "Yes");
  await send(phone, old.id, "interactive");
  assert.equal(await rent(), 300000000);
  await send(phone, current.id, "interactive");
  assert.equal(await rent(), 350000000);
  assert.deepEqual(await db.query("SELECT * FROM neo_reminders"), saved);
});

for (const approve of ["Allow alerts", "Confirm watch"]) {
  test("replacement invalidates an earlier watch review for " + approve, async t => {
    const { db, send, question, buttons } = await setup(t);
    const phone = "+2348019700514";
    await send(phone, question);
    if (approve === "Confirm watch") {
      await db.execute(`INSERT INTO neo_notification_permissions (participant_id, scope, scope_key, granted)
        SELECT id, 'purpose', 'apartment_match_alerts', TRUE FROM users WHERE phone_number=$1`, [phone]);
    }
    await send(phone, "Notify me");
    assert.match(await send(phone, "Flexible"), new RegExp(approve));
    const old = buttons.find(b => b.title === approve)!;
    assert.ok(old);
    const state = async () => ({
      permissions: await db.query("SELECT * FROM neo_notification_permissions WHERE scope_key='apartment_match_alerts'"),
      searches: await db.query("SELECT area_label, status, notification_consent, version FROM homes_search_subscriptions"),
      registrations: await db.query("SELECT id FROM homes_search_events WHERE event_type='commerce_watch_registered'"),
    });
    const before = await state();
    assert.equal(before.permissions.length, approve === "Confirm watch" ? 1 : 0);
    assert.deepEqual(before.registrations, []);
    assert.equal(before.searches[0].notification_consent, false);
    assert.match(await send(phone, "I need a 2 bedroom apartment in Jabi, budget ₦4m per year"), /Jabi.*replace.*Karsana/is);
    const keep = buttons.find(b => b.title === "Keep search")!;
    await send(phone, approve);
    assert.deepEqual(await state(), before);
    await send(phone, old.id, "interactive");
    assert.deepEqual(await state(), before);
    assert.match(await send(phone, keep.id, "interactive"), /kept.*Karsana/i);
    await send(phone, approve);
    assert.deepEqual(await state(), before);
    t.mock.timers.tick(16 * 60_000);
    await send(phone, old.id, "interactive");
    assert.deepEqual(await state(), before);
    await send(phone, "Notify me");
    assert.match(await send(phone, "Flexible"), new RegExp(approve));
    const fresh = buttons.find(b => b.title === approve)!;
    assert.notEqual(fresh.id, old.id);
    await send(phone, old.id, "interactive");
    assert.deepEqual((await state()).registrations, []);
    assert.match(await send(phone, fresh.id, "interactive"), /watching.*Karsana/is);
    assert.equal((await state()).registrations.length, 1);
  });
}

test("a refused replacement stays cancelled and a completed one identifies the new draft", async t => {
  const { db, send, question, buttons } = await setup(t);
  const phone = "+2348019700515";
  const request = "I need a 2 bedroom apartment in Jabi, budget ₦4m per year";
  await send(phone, question);
  await send(phone, request);
  const old = buttons.find(b => b.title === "Replace search")!;
  assert.match(await send(phone, "Don't replace my search"), /kept/i);
  assert.match(await send(phone, old.id, "interactive"), /no longer current/i);
  assert.deepEqual(await db.query("SELECT area_label FROM homes_search_subscriptions"), [{ area_label: "Karsana" }]);
  await send(phone, request);
  await send(phone, "Replace search");
  assert.match(await send(phone, "Are you watching for me?"), /Jabi.*alerts are off/is);
});

test("home details add up over several messages, and Neo asks only for what is missing", async t => {
  const { send, state } = await quoting(t);
  let count = 0;
  for (const [messages, home, rent] of [
    [["I need an apartment", "Rent", "Apartment for Ilorin, two bedroom, 500k per annum"], "two bedroom apartment in Ilorin", 500_000],
    // A yearly rent also answers “rent, buy or short stay?”, and the bedrooms named before it are kept.
    [["I want to rent an apartment", "Apartment in Ilorin, two bedroom, 500k per annum"], "two bedroom apartment in Ilorin", 500_000],
    [["I need a two bedroom apartment", "ilorin", "500k"], "two bedroom apartment in ilorin", 500_000],
    [["I need an apartment", "Rent", "Ilorin, 500k", "two bedroom"], "two bedroom in Ilorin", 500_000],
    [["I need a two bedroom flat in Abuja", "my budget is 1m a year"], "two bedroom flat in Abuja", 1_000_000],
    [["I need an apartment", "Rent", "Ilorin, Kwara", "₦450,000", "3 bedrooms"], "3 bedroom in Ilorin, Kwara", 450_000],
  ] as const) {
    const phone = "+23480197007" + String(++count).padStart(2, "0");
    let reply = "";
    for (const message of messages) reply = await send(phone, message);
    assert.match(reply, new RegExp("You asked for a " + home + ", up to ₦" + rent.toLocaleString("en-NG")), messages.join(" > "));
    assert.partialDeepStrictEqual(await state(phone), { rent, step: "results", status: "draft", consent: false });
  }
  const phone = "+2348019700720";
  understood.set("50k per month", { purpose: "change_home", extractedEntities: { maximumPriceNaira: 600_000 } });
  assert.equal(await send(phone, "I need a two bedroom flat in Abuja"), "So far I have: two bedroom flat, Abuja. What yearly rent limit should I check?");
  assert.match(await send(phone, "50k per month"), /Should I look for this: two bedroom flat, Abuja, up to ₦600,000 a year\?$/);
  assert.match(await send(phone, "No"), /^So far I have: two bedroom flat, Abuja\. What yearly rent/);
  assert.equal(await state(phone), undefined);
  // A wrong area can be corrected before the search is complete, and a question about updates changes nothing.
  for (const correction of ["I meant Ilorin", "Change the area to Kubwa", "Area is Jabi", "Actually Lekki", "in Gwarinpa"])
    assert.match(await send(phone, correction), new RegExp("^So far I have: two bedroom flat, " + correction.split(" ").at(-1) + "\\. What yearly rent"), correction);
  assert.match(await send(phone, "Any updates on the apartment?"), /^So far I have: two bedroom flat, Gwarinpa\. What yearly rent/);
  // A new request starts again. Nothing of the unfinished one is carried into it.
  await send(phone, "Find me black sneakers under ₦20,000.");
  assert.match(await send(phone, "I need an apartment in Lekki"), /^So far I have: two bedroom flat, Gwarinpa\. Should I look for this: apartment, Lekki\?$/);
  assert.equal(await send(phone, "yes"), "So far I have: apartment, Lekki. What yearly rent limit should I check?");
});

test("an unfinished home search never takes a budget, name or remark about something else", async t => {
  const { db, send, state } = await quoting(t);
  let count = 0;
  const next = () => "+2348019700" + String(800 + ++count);
  for (const messages of [["Increase the second budget by ₦10,000."], ["my budget for a phone is 100k"], ["Samsung 500k"], ["iPhone 13, 500k"], ["Never mind"],
    ["I have two budgets: ₦100,000 for a phone and ₦30,000 for headphones.", "Increase the second budget by ₦10,000.", "What are my two budgets now?"],
    ["Find me black sneakers under ₦20,000.", "My friend has an apartment in Lekki for 3m"]]) {
    const phone = next();
    await send(phone, "I need a two bedroom flat in Abuja");
    for (const message of messages) assert.doesNotMatch(await send(phone, message), /apartment type|yearly rent|So far I have|the area\?/i, message);
    // After another topic, naming the home goes on with it, and nothing of that topic was mixed in. Neo shows the home before it saves it.
    assert.match(await send(phone, "two bedroom flat, 900k per annum"), /Should I look for this: two bedroom flat, Abuja, up to ₦900,000 a year\?$/, messages.join(" > "));
    assert.match(await send(phone, "Yes"), /two bedroom flat in Abuja, up to ₦900,000/i, messages.join(" > "));
  }
  // After talk about a phone, an amount may be for either, so it is shown and not saved.
  const either = next();
  for (const message of ["I need a two bedroom flat in Abuja", "my budget for a phone is 100k"]) await send(either, message);
  assert.match(await send(either, "500k"), /Should I look for this: two bedroom flat, Abuja, up to ₦500,000 a year\?$/);
  assert.equal(await state(either), undefined);
  // Ordinary words never become the area. A name Neo does not know is asked about, and nothing is saved without a yes.
  for (const message of ["Never mind", "I don't know", "Somewhere quiet", "Why", "Hello", "March", "Lekki or Ajah", "Anywhere"]) {
    const phone = next();
    await send(phone, "I need an apartment"); await send(phone, "Rent");
    assert.doesNotMatch(await send(phone, message), /So far I have|the area\?/i, message);
    assert.equal(await state(phone), undefined, message);
  }
  assert.deepEqual(await db.query("SELECT 1 FROM homes_search_subscriptions WHERE status<>'draft' OR notification_consent"), []);
});

test("an unfinished home search takes edits in ordinary words and is dropped on request", async t => {
  const { send, state } = await quoting(t);
  const phone = "+2348019700780", dropped = "+2348019700781";
  await send(phone, "I need a two bedroom flat with a balcony");
  understood.set("a flat with a balcony in Ilorin", { purpose: "change_home", extractedEntities: { location: "Ilorin", otherWishes: "a balcony" } });
  understood.set("my budget is 400k to 500k", { purpose: "change_home", extractedEntities: { maximumPriceNaira: 500_000 } });
  understood.set("50k monthly", { purpose: "change_home", extractedEntities: { maximumPriceNaira: 600_000 } });
  assert.match(await send(phone, "a flat with a balcony in Ilorin"), /^So far I have: two bedroom flat, Ilorin\..*left the rest out\. What yearly rent/);
  assert.match(await send(phone, "50k monthly"), /Should I look for this: two bedroom flat, Ilorin, up to ₦600,000 a year\?$/);
  assert.match(await send(phone, "my budget is 400k to 500k"), /two bedroom flat, Ilorin, up to ₦500,000 a year\. Should I search for this\?$|Should I look for this: two bedroom flat, Ilorin, up to ₦500,000 a year\?$/);
  // “A flat with a balcony in Ilorin” could have been about any flat, so the whole home is shown before it is saved.
  assert.match(await send(phone, "Change my apartment budget to ₦600k"), /Should I look for this: two bedroom flat, Ilorin, up to ₦600,000 a year\?$/);
  assert.equal(await state(phone), undefined);
  assert.match(await send(phone, "yes"), /two bedroom flat in Ilorin, up to ₦600,000/);
  await send(dropped, "I need a two bedroom flat in Jos");
  understood.set("don't save this", { purpose: "stop_home" });
  assert.match(await send(dropped, "don't save this"), /stop looking for this home: two bedroom flat in Jos\?.*not saved/i);
  assert.match(await send(dropped, "Yes"), /won’t look for that home/i);
  assert.equal(await state(dropped), undefined);
});

test("an area Neo has no list for is shown back, and one yes saves exactly the home that was shown", async t => {
  const { send, state, buttons, question } = await quoting(t);
  const phone = "+2348019700760", saved = "+2348019700761", tap = (to: string) => send(to, buttons.find(b => b.title === "Yes")!.id, "interactive");
  await send(phone, "I need a two bedroom flat");
  assert.match(await send(phone, "in zanguwa"), /^So far I have: two bedroom flat, zanguwa\. What yearly rent/);
  assert.match(await send(phone, "500k"), /two bedroom flat in zanguwa, up to ₦500,000/);
  assert.partialDeepStrictEqual(await state(phone), { area: "zanguwa", rent: 500_000, status: "draft", consent: false });
  // With a saved search the new home is a preview, and “Replace search” saves exactly the home that was shown.
  await send(saved, question);
  understood.set("My sister wants two bedrooms around Zanguwa, 500k tops", { purpose: "start_home", extractedEntities: { location: "Zanguwa", size: "two bedroom flat", maximumPriceNaira: 500_000 } });
  assert.match(await send(saved, "My sister wants two bedrooms around Zanguwa, 500k tops"), /Should I look for this: two bedroom flat, Zanguwa, up to ₦500,000 a year\? Your Karsana search is unchanged/);
  assert.match(await tap(saved), /two bedroom flat in Zanguwa, up to ₦500,000 a year.*Replace your Karsana search/is);
  assert.partialDeepStrictEqual(await state(saved), { area: "Karsana" });
  await send(saved, "Replace search");
  assert.partialDeepStrictEqual(await state(saved), { area: "Zanguwa", rent: 500_000 });
  assert.match(await send(saved, "Any updates on the apartment?"), /Zanguwa/i);
});

test("while Neo asks about a new home, a correction goes to that home and not to the saved search", async t => {
  const { send, say, state, question } = await quoting(t);
  for (const [n, message] of ["Change the area to Lekki", "I meant Lekki", "Actually in Lekki", "Actually Lekki"].entries()) {
    const phone = "+234801970078" + n;
    await send(phone, question);
    const asked = await say(phone, "I need a two bedroom flat in Ilorin");
    assert.match((await say(phone, message, n === 0 ? asked.id : undefined)).reply, /^So far I have: two bedroom flat, Lekki\. What yearly rent limit.*Your Karsana search is unchanged/, message);
    assert.match(await send(phone, "Change my budget to ₦500k"), /Should I look for this: two bedroom flat, Lekki, up to ₦500,000 a year\?.*Your Karsana search is unchanged/is, message);
    assert.match(await send(phone, "Yes"), /two bedroom flat in Lekki, up to ₦500,000.*Replace your Karsana search/is, message);
    assert.partialDeepStrictEqual(await state(phone), { area: "Karsana", rent: 3_000_000 });
  }
});

test("every yes or no answers the question Neo asked", async t => {
  const { send, state } = await quoting(t);
  const kept = "+2348019700812";
  // A no to another home keeps the one that was waiting, also when it was complete.
  await send(kept, "I need a flat in Lekki that must have parking, 2m a year");
  assert.equal(await state(kept), undefined);
  assert.match(await send(kept, "Yes"), /flat in Lekki, up to ₦2,000,000/);
  for (const [n, [answer, reply]] of ([["Yes, Lekki", /You asked for a two bedroom flat in Lekki, up to ₦900,000/], ["Yes, thank you", /You asked for a two bedroom flat in Lekki, up to ₦900,000/], ["Ok", /You asked for a two bedroom flat in Lekki, up to ₦900,000/],
    ["Yes, 3 bedroom", /Should I look for this: 3 bedroom flat, Lekki, up to ₦900,000/], ["1m", /^So far I have: two bedroom flat, Abuja\. Should I look for this: two bedroom flat, Lekki, up to ₦1,000,000/],
    ["Change my budget to ₦1m", /Should I look for this: two bedroom flat, Lekki, up to ₦1,000,000/], ["Change the area to Ikeja", /Should I look for this: two bedroom flat, Ikeja, up to ₦900,000/],
    ["I meant Ikeja", /Should I look for this: two bedroom flat, Ikeja, up to ₦900,000/], ["No", /^So far I have: two bedroom flat, Abuja\. What yearly rent/]] as const).entries()) {
    const phone = "+234801970082" + n;
    await send(phone, "I need a two bedroom flat in Abuja");
    assert.match(await send(phone, "Lekki, 900k"), /^So far I have: two bedroom flat, Abuja\. Should I look for this: two bedroom flat, Lekki, up to ₦900,000 a year\?/);
    assert.match(await send(phone, answer), reply, answer);
    assert.equal(Boolean(await state(phone)), reply.source.startsWith("You asked"), answer);
  }
});

test("a complete request keeps its city, its rent and every word of its area", async t => {
  const { send, state } = await quoting(t);
  for (const [n, area] of ["Bodija, Ibadan", "Opebi, Ikeja", "lagos ikorodu", "wuse zone 4"].entries()) {
    const phone = "+234801970080" + n;
    await send(phone, `I need a 2 bedroom flat in ${area}, 500k a year`);
    assert.partialDeepStrictEqual(await state(phone), { area, rent: 500_000, status: "draft" }, area);
  }
  const phone = "+2348019700805", address = "+2348019700807";
  await send(phone, "I need an apartment"); await send(phone, "Rent");
  // “Furnished” is more than the details Neo saves, so the home is shown first.
  understood.set("A furnished 2 bedroom flat in Yaba, 2m", { purpose: "change_home", extractedEntities: { location: "Yaba", size: "2 bedroom flat", maximumPriceNaira: 2_000_000, otherWishes: "furnished" } });
  assert.match(await send(phone, "A furnished 2 bedroom flat in Yaba, 2m"), /left the rest out\. Should I look for this: 2 bedroom flat, Yaba, up to ₦2,000,000 a year\?$/);
  assert.match(await send(phone, "Yes"), /2 bedroom flat in Yaba, up to ₦2,000,000 a year/);
  // A street address is never used or repeated, before and after a search is saved.
  understood.set("The flat in No 12 Allen Avenue, 3m", { purpose: "change_home", extractedEntities: { location: "12 Allen Avenue", maximumPriceNaira: 3_000_000 } });
  await send(address, "I need an apartment"); await send(address, "Rent");
  const reply = await send(address, "The flat in No 12 Allen Avenue, 3m");
  assert.match(reply, /can’t search by exact address.*What area and apartment type should I check/);
  assert.doesNotMatch(reply, /Allen/);
  await send(address, "I need a two bedroom flat in Ikeja, 2m a year"); await send(address, "Yes"); await send(address, "Edit search");
  const before = await state(address);
  assert.match(await send(address, "The flat in No 12 Allen Avenue, 3m"), /can’t search by exact address.*nothing has changed yet/is);
  assert.deepEqual({ ...await state(address), open: null }, { ...before, open: null });
});

test("what the model reads as talk about something else never touches the home Neo is asking about", async t => {
  const { send, state } = await quoting(t);
  for (const [n, message] of ["Pay Ojo 50k", "Thanks, Ojo", "I'm in Lagos", "My house rent is 500k", "My friend has an apartment in Ikeja for 3m", "Does the apartment come with parking?"].entries()) {
    const phone = "+234801970079" + n;
    understood.set(message, null);
    await send(phone, "I need a two bedroom flat in Abuja");
    assert.doesNotMatch(await send(phone, message), /up to ₦|So far/, message);
    assert.equal(await state(phone), undefined, message);
    // The home still waits for its rent, and is shown before it is saved.
    assert.match(await send(phone, "500k"), /Should I look for this: two bedroom flat, Abuja, up to ₦500,000 a year\?$/, message);
    assert.equal(await state(phone), undefined, message);
    assert.match(await send(phone, "Yes"), /You asked for a two bedroom flat in Abuja, up to ₦500,000/, message);
  }
  // A remark that the model takes for a detail is offered as the limit, never saved before a yes.
  const rent = "+2348019700797";
  await send(rent, "I need a two bedroom flat in Abuja");
  assert.match(await send(rent, "the house rent is 500k"), /^So far I have: two bedroom flat, Abuja\. Should I look for this: two bedroom flat, Abuja, up to ₦500,000 a year\?/);
  assert.equal(await state(rent), undefined);
  assert.match(await send(rent, "No"), /^So far I have: two bedroom flat, Abuja\. What yearly rent/);
});

test("the details of two homes are never mixed, and a must-have is never dropped in silence", async t => {
  const { send, state } = await quoting(t);
  const phone = "+2348019700770", must = "+2348019700771", refused = "+2348019700772";
  await send(phone, "I need a two bedroom flat in Abuja");
  assert.match(await send(phone, "I need a duplex in Lekki that must have parking"), /^So far I have: two bedroom flat, Abuja\..*left the rest out\. Should I look for this: duplex, Lekki\?/);
  assert.match(await send(phone, "Yes"), /^So far I have: duplex, Lekki\. What yearly rent/);
  assert.match(await send(phone, "1m a year"), /Should I look for this: duplex, Lekki, up to ₦1,000,000 a year\?$/);
  assert.match(await send(phone, "Yes"), /duplex in Lekki, up to ₦1,000,000/);
  for (const to of [must, refused]) {
    assert.match(await send(to, "I need a flat in Lekki, 2m a year, must have parking"), /left the rest out\. Should I look for this: flat, Lekki, up to ₦2,000,000 a year\?/);
    assert.equal(await state(to), undefined);
  }
  assert.match(await send(must, "Yes"), /flat in Lekki, up to ₦2,000,000/);
  await send(refused, "No");
  assert.equal(await state(refused), undefined);
});

test("a detail that quotes another message is not an answer to the home question", async t => {
  const { send, say, state } = await quoting(t);
  const phone = "+2348019700740";
  const other = await say(phone, "Find me black sneakers under ₦20,000."), before = (await say(phone, "I need a two bedroom flat in Abuja"), await state(phone));
  assert.equal(before, undefined);
  assert.match((await say(phone, "500k", other.id)).reply, /Should I look for this: two bedroom flat, Abuja, up to ₦500,000/);
  assert.equal(await state(phone), undefined);
  assert.match(await send(phone, "No"), /^So far I have: two bedroom flat, Abuja\. What yearly rent/);
  const again = await say(phone, "I meant Jabi");
  assert.match((await say(phone, "500k", again.id)).reply, /two bedroom flat, Jabi, up to ₦500,000/i);
  await send(phone, "Yes");
  assert.match(await send(phone, "Any updates on the apartment?"), /Jabi, up to ₦500,000/i);
});

test("details of another home add up while a saved search stays as it is", async t => {
  const { send, question, state } = await quoting(t);
  const draft = "+2348019700750", active = "+2348019700751";
  await send(draft, question);
  const saved = await state(draft);
  for (const [message, reply] of [["I need a two bedroom apartment", /two bedroom apartment\. What area and yearly rent limit/i],
    ["Ilorin", /two bedroom apartment, Ilorin\. What yearly rent limit.*Your Karsana search is unchanged/i]] as const) {
    assert.match(await send(draft, message), reply, message);
    assert.deepEqual(await state(draft), saved, message);
  }
  assert.match(await send(draft, "500k"), /two bedroom apartment in Ilorin, up to ₦500,000.*replace your Karsana search/is);
  assert.partialDeepStrictEqual(await state(draft), { area: "Karsana", rent: 3_000_000 });
  await send(draft, "Replace search");
  assert.partialDeepStrictEqual(await state(draft), { area: "Ilorin", rent: 500_000, step: "results" });
  // After “Edit search”, one detail changes only that detail, and only after an answer.
  await send(draft, "Edit search");
  assert.match(await send(draft, "650k"), /two bedroom apartment in Ilorin, up to ₦650,000.*Confirm change.*nothing has changed yet/is);
  assert.partialDeepStrictEqual(await state(draft), { area: "Ilorin", rent: 500_000 });
  await send(draft, "Confirm change");
  assert.partialDeepStrictEqual(await state(draft), { area: "Ilorin", rent: 650_000, step: "results" });
  await send(draft, "Edit search");
  assert.match(await send(draft, "Abuja, 3 bedroom"), /3 bedroom apartment in Abuja, up to ₦650,000.*Confirm change/is);
  await send(draft, "Keep old search");
  assert.partialDeepStrictEqual(await state(draft), { area: "Ilorin", rent: 650_000 });
  // A running watch is never changed by details of another home.
  for (const message of [question, "Notify me", "Flexible", "Allow alerts"]) await send(active, message);
  const watching = await state(active);
  assert.partialDeepStrictEqual(watching, { status: "active", area: "Karsana" });
  assert.match(await send(active, "I need a flat in Ilorin"), /flat, Ilorin\. What yearly rent limit.*Your Karsana search is unchanged/i);
  assert.match(await send(active, "500k"), /flat in Ilorin, up to ₦500,000.*Your Karsana search is unchanged/is);
  assert.partialDeepStrictEqual(await state(active), { status: "active", area: "Karsana", rent: 3_000_000, version: (watching as { version: number }).version, consent: true });
});

test("a home they ask Neo not to save is shown and never saved, however many messages it takes", async t => {
  const { db, send, state, question } = await quoting(t);
  const change = (text: string, extractedEntities: Meaning["extractedEntities"]) => understood.set(text, { purpose: "change_home", extractedEntities });
  change("I no want make you save am. 2m a year", { maximumPriceNaira: 2_000_000, saveHome: "no" });
  change("I’d rather you didn’t hold on to this one", { saveHome: "no" });
  change("Yes but don't save it", { saveHome: "no" });
  change("150k monthly. Don't save it", { maximumPriceNaira: 1_800_000, saveHome: "no" });
  const shown = /two bedroom flat in Yaba, up to ₦[\d,]+ a year.* Nothing was saved\.$/s;
  for (const [n, messages] of [
    ["I need a two bedroom flat in Yaba, 2m a year. Don't save it"],
    ["I need a two bedroom flat in Yaba. Don't save it", "2m a year"],
    ["I need a two bedroom flat in Yaba", "I’d rather you didn’t hold on to this one", "2m a year"],
    ["I need a two bedroom flat in Yaba", "I no want make you save am. 2m a year"],
    ["I need a two bedroom flat in Yaba", "150k monthly. Don't save it"],
    ["I need an apartment, don't save it", "Rent", "two bedroom flat in Yaba", "2m a year"],
    ["I need an apartment", "I’d rather you didn’t hold on to this one", "Rent", "two bedroom flat, Yaba, 2m a year"],
    ["I need a two bedroom flat in Abuja", "Yaba, 2m", "Yes but don't save it"],
  ].entries()) {
    const phone = "+234801970061" + n;
    for (const [i, message] of messages.entries()) {
      const reply = await send(phone, message);
      assert.equal(shown.test(reply), i === messages.length - 1, messages.slice(0, i + 1).join(" > ") + " → " + reply);
    }
    // No question stays open, so a later yes has nothing to save.
    assert.deepEqual(await db.query("SELECT action_type FROM platform_pending_confirmations WHERE domain='homes' AND status='awaiting_confirmation' AND action_type<>'ask_before_saving'"), [], messages.join(" > "));
    await send(phone, "Yes");
    assert.equal(await state(phone), undefined, messages.join(" > "));
  }
  // A saved search stays as it is, and its change is not offered.
  const phone = "+2348019700620";
  await send(phone, question);
  const before = await state(phone);
  for (const message of ["I need a two bedroom flat in Yaba, 2m a year. Don't save it", "Change the area to Yaba but don't save it"]) {
    change(message, { location: "Yaba", saveHome: "no" });
    if (message.startsWith("I need")) understood.delete(message);
    assert.match(await send(phone, message), /Yaba.*Nothing was saved\. Your Karsana search is unchanged\.$/s, message);
    await send(phone, "Yes");
    assert.deepEqual(await state(phone), before, message);
  }
  // The wish waits with “Which home do you mean?” too.
  await send(phone, "I need a two bedroom flat in Yaba");
  understood.set("2m a year, and don’t hold on to it", { purpose: "change_home", extractedEntities: { maximumPriceNaira: 2_000_000, saveHome: "no" } });
  await send(phone, "How do I boil rice?");
  assert.match(await send(phone, "2m a year, and don’t hold on to it"), /^Which home do you mean/);
  assert.match(await send(phone, "The new one"), /two bedroom flat in Yaba, up to ₦2,000,000.*Nothing was saved\. Your Karsana search is unchanged\.$/s);
  assert.partialDeepStrictEqual(await state(phone), { area: "Karsana", rent: 3_000_000 });
  assert.equal((await db.query("SELECT 1 FROM homes_search_subscriptions")).length, 1);
});

test("a message that says more than a plain request is shown back before anything is saved", async t => {
  const { send, state } = await quoting(t);
  // The planner is given as wrong as it can be here: it misses the month, the question, the wish and the refusal, and reports only the amount.
  for (const [n, rest] of ["for 150k pm", "for 150k p/m", "for 150k pcm", "for 150k/mth", "for 150k month", "for 150k monthly", "for 150k per calendar month", "for 150k every 30 days", "for 150k a night", "for 40k weekly",
    "for 3m for two years", "for 2m a year, or Surulere", "for 2m a year from March", "for 2m a year, furnished", "for 2m a year and a plumber", "at least 2m a year", "for 2k dollars a year",
    "for 150k, preferably paid monthly", "for 3m, preferably for two years", "for 2m a year, preferably with nothing saved", "for 2m a year, preferably also a one bedroom in Ikeja",
    "for 2m a year but I'd rather not save it", "up to 2m a year. Nothing should be saved"].entries()) {
    const phone = "+2348019706" + String(100 + n), message = "I need a two bedroom flat in Yaba " + rest, amount = /\d+(?=[km])/.exec(rest)![0];
    understood.set(message, { purpose: "start_home", extractedEntities: { location: "Yaba", size: "two bedroom flat", maximumPriceNaira: Number(amount) * (/\dk/.test(rest) ? 1000 : 1_000_000) } });
    assert.match(await send(phone, message), /Should I look for this: two bedroom flat, Yaba, up to ₦[\d,]+ a year(?:, preferably .+)?\?$/, message);
    assert.equal(await state(phone), undefined, message);
  }
  for (const [n, message] of ["I want to rent my two bedroom flat in Yaba for 2m a year", "Did you find a two bedroom flat in Yaba for 2m a year", "How easy is it to find a two bedroom flat in Yaba for 2m a year", "My friend needs a two bedroom flat in Yaba for 2m a year", "I no longer need a two bedroom flat in Yaba for 2m a year"].entries()) {
    const phone = "+2348019706" + String(150 + n);
    understood.set(message, { purpose: "start_home", extractedEntities: { location: "Yaba", size: "two bedroom flat", maximumPriceNaira: 2_000_000 } });
    await send(phone, message);
    assert.equal(await state(phone), undefined, message);
  }
  // The planner heard a wish that the words do not show: Neo says that it left it out, and asks.
  const plain = "I need a one bedroom flat in Yaba for 2m a year", heard = "+2348019706160";
  understood.set(plain, { purpose: "start_home", extractedEntities: { location: "Yaba", size: "one bedroom flat", maximumPriceNaira: 2_000_000, otherWishes: "quiet" } });
  assert.match(await send(heard, plain), /left the rest out\. Should I look for this: one bedroom flat, Yaba, up to ₦2,000,000 a year\?$/);
  assert.equal(await state(heard), undefined);
  // A plain request needs no second question.
  understood.set("hello, please find me a 3 bedroom duplex in Lekki, not more than ₦8,000,000 yearly", { purpose: "start_home", extractedEntities: { location: "Lekki", size: "3 bedroom duplex", maximumPriceNaira: 8_000_000 } });
  for (const [n, message] of ["I need a two bedroom flat in Yaba for 2m a year", "2 bedroom flat, Yaba, 1.5m", "I need a two bedroom flat in Yaba, my maximum budget is 2m a year, preferably in an estate", "hello, please find me a 3 bedroom duplex in Lekki, not more than ₦8,000,000 yearly",
    "We want to rent a self contain in Akoka, 500k per annum", "I need a 2 bedroom apartment in Jabi, budget ₦4m per year"].entries()) {
    const phone = "+2348019706" + String(170 + n);
    assert.match(await send(phone, message), /You asked for a .+ a year/, message);
    assert.partialDeepStrictEqual(await state(phone), { status: "draft", consent: false }, message);
  }
});

test("rent, buy or short stay is an answer only right after Neo asked it", async t => {
  const { send, state } = await quoting(t);
  const phone = "+2348019706190";
  assert.match(await send(phone, "I need an apartment"), /rent, buy or book a short stay\?$/);
  assert.match(await send(phone, "Buy"), /only check long-term rentals/);
  await send(phone, "Find me black sneakers under ₦20,000.");
  assert.doesNotMatch(await send(phone, "Buy"), /rental/i);
  assert.equal(await state(phone), undefined);
});

const inYaba = { location: "Yaba", size: "two bedroom flat", maximumPriceNaira: 2_000_000 };
test("a wish not to save holds whatever else the message is about", async t => {
  const { send, state, question, buttons } = await quoting(t);
  const wish = "Don’t save it, I will come back to it later", restated = "Somewhere in Yaba for the two of us, 2 bed, 2m tops";
  understood.set(restated, { purpose: "start_home", extractedEntities: inYaba });
  understood.set("Back to that flat", { purpose: "resume_home" });
  for (const [n, purpose] of (["leave_home", "resume_home", "request_home_alert", "answer", "change_home", "stop_home"] as const).entries()) {
    understood.set(wish, { purpose, extractedEntities: { saveHome: "no" } });
    const phone = "+234801970640" + n, shown = "+234801970641" + n, other = "+23480197065" + n;
    // The details come later.
    await send(phone, "I need a two bedroom flat"); await send(phone, wish);
    assert.match(await send(phone, "Yaba, 2m a year"), /two bedroom flat in Yaba.*Nothing was saved\.$/s, purpose);
    assert.equal(await state(phone), undefined, purpose);
    // The whole home was on offer already, and a later yes shows it and saves nothing.
    await send(shown, restated); await send(shown, wish); await send(shown, "Back to that flat"); await send(shown, "Yes");
    assert.equal(await state(shown), undefined, purpose);
    // It also ends the offer to replace or change the saved search.
    for (const [ask, answer] of [["I need a two bedroom flat in Yaba, 2m a year", "Replace search"], ["Change the area to Lekki", "Confirm change"]] as const) {
      const person = other + (ask.startsWith("I") ? 0 : 1);
      await send(person, question);
      const saved = await state(person);
      assert.match(await send(person, ask), /Reply “/, purpose);
      const button = buttons.find(({ title }) => title === answer)!;
      const reply = await send(person, wish);
      if (purpose === "leave_home") assert.match(reply, /Your search is still saved: one-bedroom apartment in Karsana/, ask);
      if (purpose !== "stop_home") await send(person, "Yes");
      await send(person, answer);
      await send(person, button.id, "interactive");
      assert.partialDeepStrictEqual(await state(person), { area: "Karsana", version: (saved as { version: number }).version }, purpose + " / " + ask);
    }
  }
  // Said about a search that Neo saved already, it asks whether to stop.
  const phone = "+2348019706439";
  understood.set("Please don’t keep that", { purpose: "change_home", openItem: "saved_home", extractedEntities: { saveHome: "no" } });
  await send(phone, question);
  assert.match(await send(phone, "Please don’t keep that"), /^Should I stop looking for this home: one-bedroom apartment in Karsana/);
  assert.partialDeepStrictEqual(await state(phone), { area: "Karsana" });
});

test("a wish not to save belongs to one home, can be taken back, and is never read from single words", async t => {
  const { send, state } = await quoting(t);
  const mother = "My mother needs a one bedroom flat in Ikeja for 1m a year, save that one please", back = "Actually you can save it. Yaba, 2m a year", agreed = "Yes, save it";
  understood.set("I need a two bedroom flat, don’t save it", { purpose: "start_home", extractedEntities: { size: "two bedroom flat", saveHome: "no" } });
  understood.set(mother, { purpose: "start_home", extractedEntities: { location: "Ikeja", size: "one bedroom flat", maximumPriceNaira: 1_000_000, saveHome: "yes" } });
  understood.set(back, { purpose: "change_home", openItem: "new_home", extractedEntities: { location: "Yaba", maximumPriceNaira: 2_000_000, saveHome: "yes" } });
  understood.set(agreed, { purpose: "change_home", openItem: "new_home", extractedEntities: { saveHome: "yes" } });
  const [first, second, third] = ["+2348019706500", "+2348019706501", "+2348019706502"];
  for (const phone of [first, second, third]) await send(phone, "I need a two bedroom flat, don’t save it");
  assert.match(await send(first, mother), /^So far I have: two bedroom flat\. Should I look for this: one bedroom flat, Ikeja, up to ₦1,000,000 a year\?$/);
  await send(first, "Yes");
  assert.partialDeepStrictEqual(await state(first), { area: "Ikeja", rent: 1_000_000 });
  // After a no, the first home is still there with its wish.
  await send(second, mother); await send(second, "No");
  assert.match(await send(second, "Yaba, 2m a year"), /two bedroom flat in Yaba.*Nothing was saved\.$/s);
  assert.equal(await state(second), undefined);
  assert.match(await send(third, back), /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?$/);
  assert.equal(await state(third), undefined);
  await send(third, agreed);
  assert.partialDeepStrictEqual(await state(third), { area: "Yaba", rent: 2_000_000 });
  // Taking the wish back holds after a no to that home too.
  const taken = "+2348019706507";
  for (const text of ["I need a two bedroom flat, don’t save it", back, "No"]) await send(taken, text);
  assert.match(await send(taken, "Yaba, 1.8m a year"), /Should I look for this: two bedroom flat, Yaba, up to ₦1,800,000 a year\?$/);
  // “Don’t save his” is about the brother's home only.
  const brother = "My brother wants a one bedroom flat in Ikeja", fourth = "+2348019706503", fifth = "+2348019706504";
  understood.set(brother, { purpose: "start_home", extractedEntities: { location: "Ikeja", size: "one bedroom flat" } });
  understood.set("Don’t save his", { purpose: "change_home", openItem: "new_home", extractedEntities: { saveHome: "no" } });
  for (const text of ["I need a two bedroom flat", brother, "Don’t save his", "No", "Yaba, 2m a year", "Yes"]) await send(fourth, text);
  assert.partialDeepStrictEqual(await state(fourth), { area: "Yaba", rent: 2_000_000 });
  // The same when the brother's home is complete: it is shown, and the first home keeps its question and its details.
  const whole = "My brother wants a one bedroom flat in Ikeja for 1m a year", sixth = "+2348019706505", seventh = "+2348019706506";
  understood.set(whole, { purpose: "start_home", extractedEntities: { location: "Ikeja", size: "one bedroom flat", maximumPriceNaira: 1_000_000 } });
  await send(sixth, "I need a two bedroom flat"); await send(sixth, whole);
  assert.match(await send(sixth, "Don’t save his"), /one bedroom flat in Ikeja.*Nothing was saved\.\nSo far I have: two bedroom flat\. What area/s);
  understood.set("Don’t save his, what is agreement fee?", { purpose: "answer", extractedEntities: { saveHome: "no" } });
  for (const text of ["I need a two bedroom flat", whole, "Don’t save his, what is agreement fee?", "Any updates on the apartment?"]) await send(seventh, text);
  assert.match(await send(seventh, "Yes"), /one bedroom flat in Ikeja.*Nothing was saved\.\nSo far I have: two bedroom flat\. What area/s);
  for (const phone of [sixth, seventh]) {
    assert.match(await send(phone, "Yaba, 2m a year"), /two bedroom flat.*Yaba, up to ₦2,000,000/s);
    await send(phone, "Yes");
    assert.partialDeepStrictEqual(await state(phone), { area: "Yaba", rent: 2_000_000 });
  }
  // It stays his home also when Neo shows it again in between.
  understood.set("It must be furnished", { purpose: "change_home", openItem: "new_home", extractedEntities: { otherWishes: "furnished" } });
  const shownAgain = "+2348019706508";
  for (const text of ["I need a two bedroom flat", brother, "It must be furnished", "Don’t save his, what is agreement fee?", "Any updates on the apartment?", "No", "Yaba, 2m a year", "Yes"]) await send(shownAgain, text);
  assert.partialDeepStrictEqual(await state(shownAgain), { area: "Yaba", rent: 2_000_000 });
  // A question about saving is not a yes, whatever the planner makes of it.
  understood.set("Would it be okay to save it?", { purpose: "change_home", openItem: "new_home", extractedEntities: { saveHome: "yes" } });
  understood.set("Somewhere in Yaba for us, 2 bed, 2m tops", { purpose: "start_home", extractedEntities: inYaba });
  await send(fifth, "Somewhere in Yaba for us, 2 bed, 2m tops");
  assert.match(await send(fifth, "Would it be okay to save it?"), /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?$/);
  assert.equal(await state(fifth), undefined);
  for (const [n, message] of ["I need a two bedroom flat in Yaba for 2m a year. Please don't forget to save it", "I don't want to keep living in Ikeja. I need a two bedroom flat in Yaba for 2m a year",
    "I need a two bedroom flat in Yaba for 2m a year so I don't have to keep renewing short lets"].entries()) {
    const phone = "+234801970651" + n;
    understood.set(message, { purpose: "start_home", extractedEntities: inYaba });
    assert.match(await send(phone, message), /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?$/, message);
    await send(phone, "Yes");
    assert.partialDeepStrictEqual(await state(phone), { area: "Yaba" }, message);
  }
});

test("a wish that the planner missed in an earlier message still leads to a question before anything is saved", async t => {
  const { send, state } = await quoting(t);
  for (const [n, [first, size, asks]] of ([["I’m looking for an apartment", "", false], ["Find me an apartment but don’t save anything", "", true],
    ["I need a two bedroom flat", "two bedroom flat", false], ["I need a two bedroom flat, abeg no save am", "two bedroom flat", true]] as const).entries()) {
    const phone = "+234801970670" + n, whole = "two bedroom flat in Yaba, 2m a year";
    understood.set(first, { purpose: "start_home", extractedEntities: size ? { size } : {} });
    understood.set(whole, { purpose: "start_home", extractedEntities: inYaba });
    await send(phone, first);
    if (!size) await send(phone, "Rent");
    const reply = await send(phone, whole);
    if (asks) {
      assert.match(reply, /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?$/, first);
      assert.equal(await state(phone), undefined, first);
    } else assert.partialDeepStrictEqual(await state(phone), { area: "Yaba", rent: 2_000_000 }, first);
  }
});

test("a no to the home on offer does not end the wish not to save it", async t => {
  const { send, state } = await quoting(t);
  const offer = "I think 2m would be fine with me", later = "Don’t save it, I will come back to it later";
  understood.set(offer, { purpose: "change_home", openItem: "new_home", extractedEntities: { maximumPriceNaira: 2_000_000 } });
  for (const [n, purpose] of (["leave_home", "answer", "request_home_alert", "change_home"] as const).entries()) {
    const phone = "+234801970680" + n;
    understood.set(later, { purpose, extractedEntities: { saveHome: "no" } });
    await send(phone, "I need a two bedroom flat in Yaba");
    assert.match(await send(phone, offer), /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?$/);
    await send(phone, later);
    if (purpose !== "change_home") await send(phone, "Any updates on the apartment?");
    await send(phone, "No");
    const reply = await send(phone, "1.8m a year");
    if (purpose !== "change_home") assert.match(reply, /up to ₦1,800,000.*Nothing was saved\.$/s, purpose);
    await send(phone, "Yes");
    assert.equal(await state(phone), undefined, purpose);
  }
});

test("a home is saved without a yes only while every message about it was plain", async t => {
  const { send, state } = await quoting(t);
  understood.set("Rent, and I will be paying every month", { purpose: "start_home", extractedEntities: { otherWishes: "pay monthly" } });
  understood.set("To rent, but please don’t save it", { purpose: "start_home" });
  understood.set("To rent please", { purpose: "start_home" });
  understood.set("I want to pay every month", { purpose: "change_home", openItem: "new_home", extractedEntities: { otherWishes: "pay monthly" } });
  understood.set("It must be furnished", { purpose: "change_home", openItem: "new_home", extractedEntities: { otherWishes: "furnished" } });
  understood.set("No save am abeg", { purpose: "change_home", openItem: "new_home" });
  understood.set("What does agreement fee mean?", null);
  const flat = "I need a two bedroom flat in Yaba", whole = "two bedroom flat in Yaba, 2m a year", opener = "I’m looking for an apartment";
  for (const [n, [messages, last, saves]] of ([
    [[opener, "Rent"], whole, true], [[opener, "To rent please"], whole, true], [[flat], "2m a year", true], [["I need a two bedroom flat", "Yaba"], "2m a year", true],
    [[opener, "Rent, and I will be paying every month"], whole, false], [[opener, "To rent, but please don’t save it"], whole, false],
    [[flat, "I want to pay every month"], "2m a year", false], [[flat, "It must be furnished"], "2m a year", false],
    [[flat, "No save am abeg"], "2m a year", false], [[flat, "What does agreement fee mean?"], "2m a year", false],
  ] as const).entries()) {
    const phone = "+23480197069" + String(n).padStart(2, "0"), name = messages.join(" > ");
    for (const message of messages) await send(phone, message);
    const reply = await send(phone, last);
    if (!saves) {
      assert.match(reply, /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?$/, name);
      assert.equal(await state(phone), undefined, name);
      await send(phone, "Yes");
    }
    assert.partialDeepStrictEqual(await state(phone), { area: "Yaba", rent: 2_000_000 }, name);
  }
});

test("the home on offer, written out again, is a yes only right after Neo showed it", async t => {
  const { send, state } = await quoting(t);
  const phone = "+2348019707020", whole = "I need a two bedroom flat in Yaba for 2m a year";
  understood.set("Somewhere in Yaba for us, 2 bed, 2m tops", { purpose: "start_home", extractedEntities: inYaba });
  understood.set(whole, { purpose: "start_home", extractedEntities: inYaba });
  understood.set("No save am abeg", null);
  await send(phone, "Somewhere in Yaba for us, 2 bed, 2m tops"); await send(phone, "No save am abeg");
  assert.match(await send(phone, whole), /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?$/);
  assert.equal(await state(phone), undefined);
  await send(phone, whole);
  assert.partialDeepStrictEqual(await state(phone), { area: "Yaba", rent: 2_000_000 });
});

test("wanting alerts for a home that is not saved yet shows its question again", async t => {
  const { send, state } = await quoting(t);
  const phone = "+2348019707010", both = "Yes, and tell me when you find one";
  understood.set("Somewhere in Yaba for us, 2 bed, 2m tops", { purpose: "start_home", extractedEntities: inYaba });
  understood.set(both, { purpose: "request_home_alert" });
  await send(phone, "Somewhere in Yaba for us, 2 bed, 2m tops");
  assert.match(await send(phone, both), /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?$/);
  assert.equal(await state(phone), undefined);
  await send(phone, "Yes");
  assert.partialDeepStrictEqual(await state(phone), { area: "Yaba", consent: false });
});

test("a wish about the saved search stays with it, whatever other home Neo is asking about", async t => {
  const { send, state } = await quoting(t);
  const lekki = "I need a two bedroom flat in Lekki for 3m a year", sister = "My sister needs a two bedroom flat in Yaba", whole = "I need a two bedroom flat in Yaba for 2m a year";
  understood.set(lekki, { purpose: "start_home", extractedEntities: { location: "Lekki", size: "two bedroom flat", maximumPriceNaira: 3_000_000 } });
  understood.set(sister, { purpose: "start_home", extractedEntities: { location: "Yaba", size: "two bedroom flat" } });
  understood.set(whole, { purpose: "start_home", extractedEntities: inYaba });
  understood.set("2m a year", { purpose: "change_home", openItem: "new_home", extractedEntities: { maximumPriceNaira: 2_000_000 } });
  const stop = "I don't need the Lekki one again, don't keep it", forget = "You can forget my Lekki one, don't keep it. I will decide later", other = "No need to keep my Lekki one saved. What does agreement fee mean?";
  for (const [message, purpose] of [[stop, "stop_home"], [forget, "leave_home"], [other, "answer"]] as const) understood.set(message, { purpose, openItem: "saved_home", extractedEntities: { saveHome: "no" } });
  for (const [n, message] of [stop, forget, other].entries()) {
    const phone = "+234801970680" + n;
    for (const text of [lekki, sister, message]) await send(phone, text);
    if (message === stop) await send(phone, "yes");
    assert.match(await send(phone, "2m a year"), /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year\?/, message);
    if (message === stop) {
      assert.match(await send(phone, "yes"), /You asked for a two bedroom flat in Yaba.*Should I keep looking\?/s);
    } else {
      assert.match(await send(phone, "yes"), /Replace your Lekki search with this one\?/, message);
      assert.partialDeepStrictEqual(await state(phone), { area: "Lekki" }, message);
    }
  }
  // The home that was to replace the search goes on after the search is stopped.
  for (const text of [lekki, whole, stop]) await send("+2348019706805", text);
  assert.match(await send("+2348019706805", "yes"), /I stopped looking.*two bedroom flat, Yaba, up to ₦2,000,000 a year\. Should I search for this\?$/s);
  // Keeping the saved search does not take back what they said about the other home.
  const refused = "My sister wants a two bedroom flat in Yaba but don't save it", keep = "Keep my Lekki one saved o. What does agreement fee mean?";
  understood.set(refused, { purpose: "start_home", extractedEntities: { location: "Yaba", size: "two bedroom flat", saveHome: "no" } });
  understood.set(keep, { purpose: "answer", openItem: "saved_home", extractedEntities: { saveHome: "yes" } });
  for (const text of [lekki, refused, keep]) await send("+2348019706806", text);
  assert.match(await send("+2348019706806", "2m a year"), /two bedroom flat in Yaba.*Nothing was saved\. Your Lekki search is unchanged\.$/s);
  // Coming back to the sister's home shows that one, not the saved search.
  understood.set("back to my sister's flat", { purpose: "resume_home", openItem: "new_home" });
  for (const text of [lekki, sister]) await send("+2348019706807", text);
  assert.match(await send("+2348019706807", "back to my sister's flat"), /^So far I have: two bedroom flat, Yaba\. What yearly rent limit/);
});

test("after they said not to save a home, the next one is shown for a yes, also when Neo had no home open", async t => {
  const { db, send, state } = await quoting(t);
  const yaba = { location: "Yaba", size: "two bedroom flat" }, plain = "Two bedroom flat in Yaba, 2m a year", less = "Two bedroom flat in Yaba, 1.8m a year";
  understood.set(plain, { purpose: "start_home", extractedEntities: inYaba });
  understood.set(less, { purpose: "start_home", extractedEntities: { ...yaba, maximumPriceNaira: 1_800_000 } });
  understood.set(plain + ", but don't save it", { purpose: "start_home", extractedEntities: { ...inYaba, saveHome: "no" } });
  understood.set("I go ask you about flat, no save am o", { purpose: "answer", extractedEntities: { saveHome: "no" } });
  understood.set("Abeg flat matter, but no save am o", { purpose: "start_home", unclear: true, extractedEntities: { saveHome: "no" } });
  unreadable.add("I need a flat. Don't save it");
  const asks = /Should I look for this: two bedroom flat, Yaba, up to ₦(?:2,000,000|1,800,000) a year\?$/i;
  for (const [n, [first, next]] of ([[plain + ", but don't save it", plain], [plain + ", but don't save it", less], ["I go ask you about flat, no save am o", plain],
    ["Abeg flat matter, but no save am o", plain], ["I need a flat. Don't save it", plain]] as const).entries()) {
    const phone = "+234801970690" + n;
    await send(phone, first);
    assert.match(await send(phone, next), asks, first);
    assert.equal(await state(phone), undefined, first);
    await send(phone, "yes");
    assert.partialDeepStrictEqual(await state(phone), { area: "Yaba", rent: next === less ? 1_800_000 : 2_000_000 }, first);
    // The yes ends it. The note held no details and no words.
    assert.deepEqual(await db.query(`SELECT c.canonical_payload_json AS payload, c.displayed_summary AS summary, c.status FROM platform_pending_confirmations c JOIN users u ON u.id=c.actor_id
      WHERE u.phone_number=$1 AND c.action_type='ask_before_saving'`, [phone]), [{ payload: '{"version":1}', summary: "Ask before a home is saved.", status: "cancelled" }], first);
  }
  // The details may come one by one.
  const phone = "+2348019706910", kind = "Two bedroom flat in Yaba";
  understood.set("I need a two bedroom flat in Yaba", { purpose: "start_home", extractedEntities: yaba });
  understood.set("2m a year, and don't save it", { purpose: "change_home", openItem: "new_home", extractedEntities: { maximumPriceNaira: 2_000_000, saveHome: "no" } });
  understood.set("2.5m a year", { purpose: "start_home", extractedEntities: { maximumPriceNaira: 2_500_000 } });
  understood.set(kind, { purpose: "change_home", openItem: "new_home", extractedEntities: yaba });
  await send(phone, "I need a two bedroom flat in Yaba");
  assert.match(await send(phone, "2m a year, and don't save it"), /Nothing was saved\.$/);
  await send(phone, "2.5m a year");
  assert.match(await send(phone, kind), /Should I look for this: two bedroom flat, Yaba, up to ₦2,500,000 a year\?$/i);
  assert.equal(await state(phone), undefined);
  // It ends after a day.
  const back = "+2348019706911", later = "+2348019706912";
  understood.set("You can save homes again", { purpose: "answer", extractedEntities: { saveHome: "yes" } });
  for (const number of [back, later]) await send(number, plain + ", but don't save it");
  await db.execute("UPDATE platform_pending_confirmations SET expires_at='2000-01-01T00:00:00.000Z' WHERE action_type='ask_before_saving' AND actor_id=(SELECT id FROM users WHERE phone_number=$1)", [later]);
  await send(later, plain);
  assert.partialDeepStrictEqual(await state(later), { area: "Yaba", rent: 2_000_000 });
  // With no home open, a wish to save one is not noted, so Neo still asks.
  await send(back, "You can save homes again");
  assert.match(await send(back, plain), asks);
});

test("a home the planner read is never taken by the words of an order, a job, a seller or an item nearby", async t => {
  const { send } = await quoting(t);
  for (const [n, words] of ["My landlord won't refund my deposit so I have to leave", "In order to stop paying for hotels I need it soon", "I want my money back from my old agent", "I need a job there too", "Call the seller of my old house",
    "Where is my order of boxes", "I want to sell my fridge before moving", "Watch the price for me", "Open a shop downstairs", "I fit get am near the road"].entries()) {
    for (const [phone, first, message] of [["+234801970660" + n, "", `I need a two bedroom flat in Yaba for 2m a year. ${words}`], ["+234801970661" + n, "I need a two bedroom flat", `${words}. Yaba, 2m a year`]] as const) {
      if (first) await send(phone, first);
      understood.set(message, { purpose: first ? "change_home" : "start_home", ...(first ? { openItem: "new_home" } : {}), extractedEntities: inYaba });
      assert.match(await send(phone, message), /Should I look for this: two bedroom flat, Yaba, up to ₦2,000,000 a year(?:, preferably .+)?\?$/, message);
    }
  }
  const job = "I need a job in Lagos and a two bedroom flat in Yaba for 2m a year";
  understood.set(job, { purpose: "start_home", extractedEntities: inYaba });
  assert.match(await send("+2348019706621", job), /Should I look for this: two bedroom flat, Yaba/);
  // “Home” is a shop category too.
  understood.set("I need home", { purpose: "start_home" });
  assert.match(await send("+2348019706622", "I need home"), /rent, buy or book a short stay|What area/);
  // The same when the planner calls it shopping.
  const shopping = "My landlord won't refund my deposit, I need a two bedroom flat in Yaba";
  understood.set(shopping, { purpose: "start_home", intent: "buyer_discovery", intents: [{ type: "search_products", confidence: 0.9 }], extractedEntities: { location: "Yaba", size: "two bedroom flat" } });
  assert.match(await send("+2348019706623", shopping), /^So far I have: two bedroom flat, Yaba/);
  // The planner read one message as both: the order is not passed over.
  const both = "Refund my order and find me a two bedroom flat in Yaba for 2m a year";
  understood.set(both, { purpose: "start_home", intents: [{ type: "request_refund", confidence: 1 }], extractedEntities: inYaba });
  const reply = await send("+2348019706620", both);
  assert.match(reply, /order/i);
  assert.doesNotMatch(reply, /Should I look for this/);
});
