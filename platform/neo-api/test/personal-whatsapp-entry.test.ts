import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { publicItemLink } from "../src/commerce/public-item";
import { insertFixtureUser } from "./canonical-participant-fixture";
import { seedExistingSeller } from "./support/existing-seller";
import { approvePersonalItem } from "./personal-approval-fixture";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { stagingSaveAllowed } from "../src/shared/provider-runtime";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });
const channelRoute = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;
const link = "https://example.invalid/sell";
async function send(body: string, fromPhoneNumber: string, options: Partial<Parameters<typeof ingestWhatsAppWebhook>[1]> = {}) {
  const eventId = randomUUID();
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute, body, messageType: "text", rawPayload: {} },
    conversationPlanner: mockConversationPlanner, ownerEntry: async () => link, savedRequestsEnabled: true, ...options,
  });
  return result.outboundMessage?.body ?? "";
}

test("a personal sale, management and housing switch stay private in the same chat", async () => {
  const phone = "+2348098000958";
  const sale = await send("I want to sell my iPhone 13 for ₦350k.", phone);
  assert.ok(sale.includes(link));
  assert.doesNotMatch(sale, /350|iPhone/);
  const manage = await send("Mark my phone as sold", phone);
  assert.ok(manage.includes(link), manage);
  assert.match(manage, /Mark as sold/);
  const housing = await send("Can you help me find a self-contained apartment around Tanke?", phone);
  assert.match(housing, /Tanke/i);
  assert.doesNotMatch(housing, /Neo Homes|shop|350|iPhone|\/sell/);
  assert.ok((await send("Go back to the phone I wanted to sell.", phone)).includes(link));
  assert.deepEqual(await db.query("SELECT id FROM merchants"), []);
  assert.deepEqual(await db.query("SELECT reference FROM neo_personal_items"), []);
});

test("a product-start phrase without a shop stays a private sale", async () => {
  const reply = await send("abeg i wan sell product now now", "+2348098000991");
  assert.ok(reply.includes(link), reply);
  assert.deepEqual(await db.query("SELECT id FROM merchants"), []);
  assert.deepEqual(await db.query("SELECT id FROM stores"), []);
});

test("open staging accepts unlisted shopping saves only on an enabled staging commerce route", () => {
  const env = { ...readEnv({ DATABASE_URL: "postgresql://localhost/neo_test" }), APP_ENV: "staging" as const, STAGING_SAVED_REQUESTS_ENABLED: true,
    STAGING_OPEN_ACCESS_ENABLED: true, STAGING_ALLOWED_RECIPIENT_PHONES: [], CLOSED_BETA_PHONE_NUMBERS: [] };
  const route = { ...channelRoute, environment: "staging" as const };
  const sender = "2348098000959";
  assert.equal(stagingSaveAllowed(env, route, sender), true);
  assert.equal(stagingSaveAllowed(env, route, "invalid"), false);
  assert.equal(stagingSaveAllowed({ ...env, APP_ENV: "production" }, route, sender), false);
  assert.equal(stagingSaveAllowed({ ...env, STAGING_SAVED_REQUESTS_ENABLED: false }, route, sender), false);
  for (const other of [undefined, { ...route, environment: "production" }, { ...route, domain: "homes" }, { ...route, enabled: false }] as const) {
    assert.equal(stagingSaveAllowed(env, other, sender), false);
  }
  const closed = { ...env, STAGING_OPEN_ACCESS_ENABLED: false, STAGING_ALLOWED_RECIPIENT_PHONES: ["+" + sender] };
  assert.equal(stagingSaveAllowed(closed, route, sender), false);
  assert.equal(stagingSaveAllowed({ ...closed, CLOSED_BETA_PHONE_NUMBERS: ["+" + sender] }, route, sender), true);
});

test("a sale interrupts saved request details without copying the item into a request", async () => {
  const phone = "+2348098000959";
  await send("Save request: shoes", phone);
  const sale = await send("Actually, I want to sell my old phone too.", phone);
  assert.ok(sale.includes(link), sale);
  assert.doesNotMatch(sale, /old phone/);
  assert.match(await send("Cancel", phone), /Nothing was listed/);
});

test("management never invents a link or changes stock when the site is unavailable", async () => {
  const result = await send("Show my listings", "+2348098000960", { ownerEntry: undefined });
  assert.match(result, /not available|aren’t available/);
  assert.doesNotMatch(result, /https?:/);
});

test("Pidgin selling and offer navigation bypass shopping and never submit an offer", async () => {
  const phone = "+2348098000961";
  const sale = await send("Abeg help me sell this phone.", phone);
  assert.ok(sale.includes(link), sale);
  const interestSite = { origin: "http://127.0.0.1:3000", tenantId: "neo", routeId: channelRoute.routeId };
  const offer = await send("Can the owner accept 330k?", phone, { interestSite });
  assert.match(offer, /Make an offer/);
  assert.match(offer, /Nothing has been sent/);
  const wrong = await send("My offers", phone, { interestSite: { ...interestSite, routeId: "another" } });
  assert.doesNotMatch(wrong, /Private item review|http/);
  for (const question of ["My offers", "How much be the last price?", "Report this listing"]) {
    assert.doesNotMatch(await send(question, phone), /Private item review|\/interest/);
  }
});

test("the same chat checks a configured housing catalogue without saving a shopping request", async () => {
  const result = await send("Can you help me find a self-contained apartment around Tanke?", "+2348098000962",
    { homesBrowseTenantId: "neo-homes" });
  assert.match(result, /no published rentals.*Tanke/i);
  assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions"), []);
});

test("the exact sale, sold and housing messages lead back to the correct task", async () => {
  const phone = "+2348098000963";
  assert.ok((await send("Help me sell my iPhone 13 for 350k around Tanke.", phone)).includes(link));
  const sold = await send("I’ve sold the phone.", phone);
  assert.ok(sold.includes(link), sold);
  assert.match(await send("Find me a self-contained apartment around Tanke.", phone), /home search.*Tanke|Tanke.*home search/i);
  assert.match(await send("2-bed in Gwarinpa", phone), /Gwarinpa/);
});

test("Tanke discovery shows only an approved, available listing to a different buyer", async () => {
  const site = { tenantId: "neo", origin: "http://127.0.0.1:3000" };
  const options = { publicItemLink: publicItemLink(site), interestSite: { ...site, routeId: channelRoute.routeId } };
  const alias = "b".repeat(32);
  const owner = "+2348098000964";
  const buyer = "+2348098000965";
  await insertFixtureUser(db, "owner", owner);
  const facts = { name: "iPhone 13", storageGB: 128, priceKobo: 35000000, quantity: 1, condition: "used", area: "Tanke",
    faults: [], acceptsOffers: true, fulfilment: "pickup", durationDays: 7 };
  await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,web_facts,expires_at)
    VALUES ('private-reference','owner','published',$1,$1,clock_timestamp()+interval '1 day')`, [JSON.stringify(facts)]);
  await approvePersonalItem(db, "private-reference", facts, "neo", 1);
  await db.execute("INSERT INTO personal_item_links(alias,tenant_id,reference) VALUES ($1,'neo','private-reference')", [alias]);
  const query = "Find me a fairly used iPhone 13, 128GB, under 370k around Tanke.";
  const result = await send(query, buyer, options);
  assert.ok(result.includes(site.origin + "/i/" + alias + "/v/1"), result);
  assert.match(result, /₦350,000/);
  assert.doesNotMatch(result, /private-reference|2348098/);
  for (const other of [query.replace("370k", "350k"), query.replace("128GB", "256GB"), query.replace("Tanke", "Gwarinpa")]) {
    assert.doesNotMatch(await send(other, buyer, options), /\/i\//);
  }
  assert.doesNotMatch(await send(query, owner, options), /\/i\//);
  await db.execute("INSERT INTO item_blocks(tenant_id,blocker_id,blocked_id) SELECT 'neo','owner',id FROM users WHERE phone_number=$1", [buyer]);
  assert.doesNotMatch(await send(query, buyer, options), /\/i\//);
  await db.execute("DELETE FROM item_blocks WHERE blocker_id='owner'");
  assert.ok((await send("Find me an iPhone 13 under 370k.", buyer, options)).includes(alias));
  await db.execute("UPDATE neo_personal_items SET state='sold' WHERE reference='private-reference'");
  assert.doesNotMatch(await send(query, buyer, options), /\/i\//);
  assert.deepEqual(await db.query("SELECT id FROM neo_demand_requests WHERE participant_id='owner'"), []);
});

test("a no-match search keeps the buyer’s words for follow-up and STOP leaves alerts off", async () => {
  const phone = "+2348098000966";
  const site = { tenantId: "neo", origin: "http://127.0.0.1:3000" };
  const options = { publicItemLink: publicItemLink(site), interestSite: { ...site, routeId: channelRoute.routeId } };
  const result = await send("Find me a fairly used iPhone 13, 128GB, under 370k around Tanke.", phone, options);
  assert.match(result, /save the request/i);
  const follow = await send("Tell me when you find one.", phone, options);
  assert.match(follow, /Tanke/);
  assert.doesNotMatch(follow, /what should I look for/i);
  const stop = await send("STOP", phone, options);
  assert.match(stop, /notifications are off/i);
  const prefs = await db.queryOne<{ opted_out: boolean }>(`SELECT opted_out FROM neo_notification_preferences n
    JOIN users u ON u.id=n.participant_id WHERE u.phone_number=$1`, [phone]);
  assert.equal(prefs?.opted_out, true);
});

test("Pidgin cancellation asks which task without changing the saved request", async () => {
  const phone = "+2348098000967";
  assert.ok((await send("I don sell am.", phone)).includes(link));
  await send("Save request: headphones", phone);
  const before = await db.query("SELECT id, state, version FROM neo_demand_requests ORDER BY id");
  assert.match(await send("I no want again.", phone), /which|what.*cancel/i);
  assert.deepEqual(await db.query("SELECT id, state, version FROM neo_demand_requests ORDER BY id"), before);
});

test("a published rental is shown with public facts only in the configured catalogue", async () => {
  const tenantId = "neo-homes";
  const now = new Date().toISOString();
  const phoneNumber = "+2348098000968";
  const { listing } = await createOrResumeHomesListingDraft(db, { tenantId, phoneNumber, actorId: phoneNumber,
    conversationIdentity: "homes:fixture", sourceRouteId: "homes-primary", sourceEventId: "fixture", traceId: "fixture", now });
  await db.execute(`UPDATE homes_listings SET status='published', apartment_type='Self-contained', area_label='Tanke',
    rent_minor_units=45000000, rent_period='annual', rent_periods_due_upfront=1, fees_confirmed=TRUE, availability_date=$1,
    published_at=$2, expires_at=$3 WHERE id=$4`, [now.slice(0, 10), now, new Date(Date.now() + 86400000).toISOString(), listing.id]);
  const search = "Find me a self-contained apartment around Tanke.";
  const phone = "+2348098000969";
  const result = await send(search, phone, { homesBrowseTenantId: tenantId });
  assert.match(result, /₦450,000/);
  assert.doesNotMatch(result, /234809|homes:fixture/);
  const limited = (rent: string) => send(`Save request: self-contained apartment, Tanke only, under ₦${rent} a year`, phone, { homesBrowseTenantId: tenantId });
  assert.match(await limited("500k"), /₦450,000/);
  assert.match(await limited("400k"), /no published rentals.*Tanke/i);
  assert.doesNotMatch(await send(search, phone, { homesBrowseTenantId: "elsewhere" }), /₦450,000/);
});

test("only the bound delivery tap can request cancellation, never a typed ID or another chat", async () => {
  const phone = "+2348098000970";
  await insertFixtureUser(db, "delivery-buyer", phone);
  const reference = randomUUID();
  await db.execute(`INSERT INTO personal_delivery_attempts(reference,tenant_id,arrangement_id,arrangement_revision,exchange_id,
    buyer_id,owner_id,item_reference,quantity,quote_id,courier,fee_kobo,payer,state,tracking_status,courier_reference)
    VALUES ($1,'neo','a',1,'e','delivery-buyer','someone','item',1,'q','sandbox',250000,'buyer','booked','booked','TEST-1')`, [reference]);
  const state = async () => (await db.queryOne<{ state: string }>("SELECT state FROM personal_delivery_attempts WHERE reference=$1", [reference]))?.state;
  const turn = async (body: string, messageType: "text" | "interactive", fromPhoneNumber = phone) => {
    const eventId = randomUUID();
    const { outboundMessage } = await ingestWhatsAppWebhook(db, { savedRequestsEnabled: true,
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber, channelRoute, body, messageType, rawPayload: {} } });
    return outboundMessage;
  };
  for (const question of ["Can you deliver it to me?", "Can you deliver it to my hostel?"]) {
    const answer = await turn(question, "text");
    assert.match(answer?.body ?? "", /no courier has been booked/);
    assert.doesNotMatch(JSON.stringify(answer?.rawPayload), /Cancel test delivery/);
  }
  await turn("delivery:cancel:" + reference, "text");
  await turn("delivery:cancel:" + reference, "interactive");
  const review = await turn("Cancel test delivery", "text");
  assert.equal(await state(), "booked");
  const choices = (review?.rawPayload as { interactive?: { buttons: { id: string; title: string }[] } })?.interactive?.buttons;
  const id = choices?.find(choice => choice.title === "Cancel test delivery")?.id;
  assert.ok(id && !id.includes(reference), JSON.stringify(choices));
  await turn(id, "interactive", "+2348098000971");
  assert.equal(await state(), "booked");
  const receipt = await turn(id, "interactive");
  assert.match(receipt?.body ?? "", /not yet confirmed/);
  assert.equal(await state(), "cancel_requested");
});

test("discovery reaches an eligible thirteenth item and discloses when the scan stops early", async () => {
  const phone = "+2348098000972";
  const site = { tenantId: "neo", origin: "http://127.0.0.1:3000", routeId: channelRoute.routeId };
  await insertFixtureUser(db, "other-owner", "+2348098000973");
  const facts = { name: "iPhone 14", storageGB: 128, priceKobo: 35000000, quantity: 1, condition: "used", area: "Tanke",
    faults: [], acceptsOffers: true, fulfilment: "pickup", durationDays: 7 };
  const query = "Find me a fairly used iPhone 14, 128GB, under 370k around Tanke.";
  const linkFor = publicItemLink(site)!;
  for (let n = 1; n <= 25; n++) {
    const reference = "scan-" + String(n).padStart(2, "0");
    await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,web_facts,expires_at)
      VALUES ($1,'other-owner','published',$2,$2,clock_timestamp()+interval '1 day')`, [reference, JSON.stringify(facts)]);
    await approvePersonalItem(db, reference, facts, "neo", 1);
    await db.execute("INSERT INTO personal_item_links(alias,tenant_id,reference) VALUES ($1,'neo',$2)", [String(n).padStart(32, "0"), reference]);
  }
  const result = await send(query, phone, { interestSite: site,
    publicItemLink: (tx, ref, version) => ref === "scan-13" ? linkFor(tx, ref, version) : Promise.resolve(undefined) });
  assert.ok(result.includes("/i/" + "13".padStart(32, "0") + "/v/1"), result);
  const partial = await send(query, phone, { interestSite: site, publicItemLink: async () => undefined });
  assert.match(partial, /only checked|couldn’t check every/i);
  assert.doesNotMatch(partial, /\/i\//);
  for (const wrong of [{ ...site, tenantId: "another" }, { ...site, routeId: "another" }, { ...site, origin: "https://example.invalid" }]) {
    assert.doesNotMatch(await send(query, phone, { interestSite: wrong, publicItemLink: linkFor }), /\/i\//);
  }
});

test("a location follow-up asks for the item without promising availability", async () => {
  const result = await send("I fit get am around Tanke?", "+2348098000974");
  assert.match(result, /which item|what item/i);
  assert.doesNotMatch(result, /in stock|available now/);
});

test("activity leaves the personal sale and saved request prompts ready for the next answer", async () => {
  const phone = "+2348098000980";
  await send("Sell my phone", phone);
  assert.match(await send("My activity", phone), /I don’t see an active/);
  const reply = await send("Publish", phone);
  assert.match(reply, /Nothing was listed/);
  assert.ok(reply.includes(link));
  await send("Save request: headphones", phone);
  assert.match(await send("My activity", phone), /headphones: waiting for your confirmation/i);
  assert.match(await send("used, Tanke only, under ₦60k", phone), /headphones.*used.*Tanke.*60,000/i);
});

test("the activity question reads only this buyer’s work on an enabled private route", async () => {
  const phone = "+2348098000975";
  const question = "What are you currently doing for me?";
  await send("Save request: headphones", phone);
  const rows = () => db.query("SELECT id, state, version FROM neo_demand_requests ORDER BY id");
  const before = await rows();
  const answer = await send(question, phone);
  assert.match(answer, /headphones: waiting for your confirmation/i);
  assert.doesNotMatch(await send(question, "+2348098000976"), /headphones/i);
  assert.doesNotMatch(await send(question, phone, { savedRequestsEnabled: false }), /headphones|Here’s what I have for you/i);
  assert.deepEqual(await rows(), before);
});

test("delivery navigates only to the configured test site and the buyer's own agreement", async () => {
  const buyer = "+2348098000977";
  await insertFixtureUser(db, "agreed-buyer", buyer);
  await insertFixtureUser(db, "agreed-owner", "+2348098000978");
  const id = randomUUID();
  await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,web_facts,expires_at)
    VALUES ('agreed-item','agreed-owner','published','{}','{}',clock_timestamp()+interval '1 day')`);
  await db.execute(`INSERT INTO item_interests(id,tenant_id,buyer_id,owner_id,reference,listing_version,revision,state,expires_at)
    VALUES ($1,'neo','agreed-buyer','agreed-owner','agreed-item',1,1,'accepted',clock_timestamp()+interval '1 day')`, [id]);
  const origin = "http://127.0.0.1:3000";
  const options = { interestSite: { tenantId: "neo", routeId: channelRoute.routeId, origin }, deliveryUrl: origin };
  const ask = "Can you deliver it to me?";
  const reply = await send(ask, buyer, options);
  assert.ok(reply.includes(origin + "/interest/delivery?conversation=" + id), reply);
  assert.match(reply, /test delivery/i);
  assert.doesNotMatch(await send(ask, "+2348098000979", options), /conversation=/);
  assert.doesNotMatch(await send(ask, buyer, { ...options, deliveryUrl: "https://example.invalid" }), /https?:/);
  assert.doesNotMatch(await send(ask, buyer, { ...options, interestSite: { ...options.interestSite, routeId: "another" } }), /https?:/);
  assert.deepEqual(await db.query("SELECT reference FROM personal_delivery_attempts WHERE buyer_id='agreed-buyer'"), []);
});

test("merchant edits bypass private listing controls outside the enabled owner route", async () => {
  const phone = "+2348098000992";
  await seedExistingSeller(db, phone);
  for (const [body, route, enabled] of [
    ["pause it", channelRoute, false],
    ["edit this item", { ...channelRoute, environment: "production" }, true],
    ["pause it", { ...channelRoute, enabled: false }, true],
  ] as const) {
    const eventId = randomUUID();
    let planned = false;
    const reply = await send(body, phone, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: route, body, messageType: "text", rawPayload: {} },
      savedRequestsEnabled: enabled,
      ownerEntry: enabled ? async () => { throw new Error("unexpected owner lookup"); } : undefined,
      conversationPlanner: { name: "merchant", plan(input) { planned = true; return mockConversationPlanner.plan(input); } },
    });
    assert.doesNotMatch(reply, /Listing controls|Your items|\/sell/i);
    assert.ok(planned, body);
  }
  assert.doesNotMatch(await send("edit this item", phone, { ownerEntry: async () => undefined }), /Listing controls|Your items|\/sell/i);
  assert.ok((await send("edit this item", phone)).includes(link));
});

test("numbers in unrelated messages do not continue a private sale", async () => {
  const phone = "+2348098000988";
  assert.ok((await send("I want to sell my phone", phone)).includes(link));
  for (const details of ["Phone case, used 5000 naira for quick sale", "Used 4K TV, ₦150,000",
    "Used 128GB iPhone 12, 250k", "Used 64GB memory card, 5000 naira"]) {
    assert.ok((await send(details, phone)).includes(link), details);
  }
  for (const text of ["new 2 bedroom flat for rent in Wuse", "I have used 2 of my data bundles",
    "Happy new year 2027", "I used 5000 naira of my data yesterday", "I need a new phone under 200k",
    "I used 5000 naira for data yesterday", "I used ₦5,000 for airtime", "I used 5k for data",
    "I used 5000 naira on data", "I used 5000 naira worth of data", "I used 5,000 naira to get airtime",
    "I used N5000 for MTN data", "I used 5k to subscribe for data",
    "I used 5000 naira airtime yesterday", "I've used 5000 naira of data", "new 3 bedroom flat in Wuse under 2m", "new 3 bedroom flat in Wuse, budget 2,000,000"]) {
    assert.ok((await send("I want to sell my phone", phone)).includes(link));
    assert.doesNotMatch(await send(text, phone), /Nothing was listed|\/sell/, text);
  }
});

test("a silent change of subject after selling gets one clarification without repeating private details", async () => {
  const phone = "+2348098000989";
  for (const text of ["I used 5000 naira for data yesterday", "Happy new year 2027", "I used ₦5,000 for airtime"]) {
    assert.ok((await send("I want to sell my phone", phone)).includes(link));
    const reply = await send(text, phone);
    assert.match(reply, /What would you like help with/i, text + ": " + JSON.stringify(reply));
    assert.doesNotMatch(reply, /sell|phone|5000|airtime|2027|data/i);
    assert.doesNotMatch(await send(text, phone), /What would you like help with/i);
  }
  await send("I want to sell my phone", phone);
  assert.match(await send("STOP", phone), /notifications are off/i);
});
