import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { listingIntent, listingView } from "../../../whatsapp/neo-commerce/src/listing-view";
import { presentPrivateReply } from "../../../whatsapp/neo-commerce/src/private-presentation";
import { createSubmission, requestReview } from "../src/commerce/owner-publication";
import { savePersonalItemDraft } from "../src/commerce/personal-items";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { WHATSAPP_PRESENTATION_LIMITS as L } from "../src/shared/presentation/limits";
import type { WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });

const entry = "https://example.invalid/sell";
const phone = (n: number) => `+23480000051${String(n).padStart(2, "0")}`;
const message = (from: string, body: string, change: Partial<WhatsAppInboundWebhookEvent> = {}): WhatsAppInboundWebhookEvent => ({
  eventId: randomUUID(), providerMessageId: randomUUID(), fromPhoneNumber: from, messageType: "text", body,
  rawPayload: {}, channelRoute: alertRoute, ...change,
});
const tap = (from: string, id: string) => message(from, id, { messageType: "interactive" });
const phoneFacts = { name: "iPhone 13", priceKobo: 35_000_000, condition: "used" as const, area: "Tanke", storageGB: 128 };

async function person(from: string) {
  const context = canonicalEntryFromVerifiedRoute(alertRoute, from)!;
  const userId = (await resolveCanonicalParticipant(db, context))!.userId;
  const ask = (event: WhatsAppInboundWebhookEvent | string, link: string | null = entry) => db.transaction(tx =>
    listingView(tx, typeof event === "string" ? message(from, event) : event, userId, link ?? undefined));
  const add = (facts: Parameters<typeof createSubmission>[4]) =>
    db.transaction(tx => createSubmission(tx, context, userId, randomUUID(), facts));
  return { context, userId, ask, add };
}

test("only whole listing questions, its own taps and numbers are claimed", () => {
  for (const body of ["Show me my listings.", "show my listings", "My listings", "my drafts?", "abeg show me my items for sale",
    "What are my listings", "What am I selling?"]) assert.deepEqual(listingIntent(message(phone(0), body)), { view: "all" }, body);
  assert.deepEqual(listingIntent(message(phone(0), "Listing 2")), { view: "number", number: 2 });
  for (const body of ["I want to sell my iPhone 13", "Show my activity", "show my listings and delete them", "cancel my listing",
    "listing 0", "2", "2. Buy milk", "what is a listing"]) assert.equal(listingIntent(message(phone(0), body)), undefined, body);
  assert.equal(listingIntent(message(phone(0), "Show my listings", { forwarded: true })), undefined);
  assert.equal(listingIntent(tap(phone(0), "listing:not-a-reference")), undefined);
  assert.equal(listingIntent(tap(phone(0), "activity:homes")), undefined);
});

test("a saved draft is shown in chat with what was already given, and nothing is written", async () => {
  const ada = await person(phone(1));
  const reference = await ada.add(phoneFacts);
  const count = () => db.queryOne(`SELECT (SELECT count(*) FROM neo_personal_items) AS items,
    (SELECT count(*) FROM audit_logs) AS audits, (SELECT max(version) FROM neo_personal_items) AS version`);
  const before = await count();

  const list = (await ada.ask("Show me my listings"))!;
  assert.match(list.body, /1\. iPhone 13 · ₦350,000 · private draft/);
  assert.doesNotMatch(list.body, /https?:/);
  assert.deepEqual(list.choices, [{ id: `listing:${reference}`, title: "Listing 1. iPhone 13", description: "₦350,000 · private draft" }]);
  assert.deepEqual(presentPrivateReply("listing", list).interactive, { type: "list", body: list.body, buttonText: "My listings",
    sections: [{ rows: [{ id: `listing:${reference}`, title: "Listing 1. iPhone 13", description: "₦350,000 · private draft" }] }] });

  for (const pick of [tap(phone(1), `listing:${reference}`), "listing 1"]) {
    const shown = (await ada.ask(pick))!;
    assert.match(shown.body, /iPhone 13\n₦350,000 · used · Tanke\nStatus: private draft\nStorage: 128 GB/);
    assert.match(shown.body, /Still needed: quantity, whether you accept offers, pickup or delivery, days to list, faults, even if there are none\./);
    assert.ok(shown.body.includes(`${entry}/items/${reference}`));
    assert.deepEqual(presentPrivateReply("listing", shown).interactive,
      { type: "button", body: shown.body, buttons: [{ id: "listing:all", title: "My listings" }] });
  }
  assert.deepEqual(await count(), before);
});

test("another person's item is never listed or opened, by tap or number", async () => {
  const ada = await person(phone(2)), bola = await person(phone(3));
  const reference = await ada.add({ ...phoneFacts, name: "Secret camera" });
  assert.match((await bola.ask("My listings"))!.body, /I don’t have a saved draft or listing for you\./);
  for (const pick of [tap(phone(3), `listing:${reference}`), "listing 1"]) {
    const answer = (await bola.ask(pick))!;
    assert.match(answer.body, /can’t find that one/);
    assert.doesNotMatch(answer.body, /Secret|https?:/);
  }
  // Someone else's account id on this number is refused.
  const wrong = await db.transaction(tx => listingView(tx, message(phone(3), "My listings"), ada.userId, entry));
  assert.deepEqual(wrong, { body: "I can’t show your listings here. Nothing was changed." });
});

test("review state, chat drafts, ended items and erasure are reported truthfully", async () => {
  const ada = await person(phone(4));
  const complete = { ...phoneFacts, quantity: 1, acceptsOffers: false, fulfilment: "pickup" as const, durationDays: 30, faults: [] };
  const waiting = await ada.add(complete);
  await db.transaction(tx => requestReview(tx, ada.userId, waiting, 1, true));
  const chat = await savePersonalItemDraft(db, ada.context, { name: "Chair" });
  const sold = await ada.add({ ...complete, name: "Sold table" });
  await db.execute(`UPDATE neo_personal_items SET state='sold', web_facts=facts, expires_at=now()+interval '1 day' WHERE reference=$1`, [sold]);
  const lapsed = await ada.add({ ...complete, name: "Lapsed desk" });
  await db.execute("UPDATE personal_web_submissions SET draft_until=now()-interval '1 second' WHERE reference=$1", [lapsed]);

  const list = (await ada.ask("my listings"))!.body;
  assert.match(list, /iPhone 13 · ₦350,000 · waiting for staff review/);
  assert.match(list, /Chair · price not set · private draft/);
  assert.doesNotMatch(list, /Sold table|Lapsed desk/);
  // A draft made in chat has no page to open.
  assert.doesNotMatch((await ada.ask(tap(phone(4), `listing:${chat.reference}`)))!.body, /https?:/);

  await db.execute(`INSERT INTO privacy_requests(id,user_id,phone_number,request_type,status,confirmation_code,requested_at)
    VALUES ($1,$2,$3,'deletion','pending',$1,$4)`, [randomUUID(), ada.userId, phone(4), new Date().toISOString()]);
  assert.deepEqual(await ada.ask("my listings"), { body: "I can’t show your listings here. Nothing was changed." });
});

test("a long list keeps every choice inside WhatsApp's limits and says what is left out", async () => {
  const ada = await person(phone(5));
  for (let i = 1; i <= 12; i++) await ada.add({ ...phoneFacts, name: `Very long collectible item number ${i}` });
  const list = (await ada.ask("my listings"))!;
  assert.equal(list.choices!.length, L.listRows);
  assert.match(list.body, /\(12\)/);
  assert.match(list.body, /2 older not shown: https:\/\/example\.invalid\/sell/);
  assert.equal(new Set(list.choices!.map(c => c.title)).size, L.listRows);
  assert.ok(list.choices!.every(c => c.title.length <= L.listRowTitle && c.description!.length <= L.listRowDescription && c.id.length <= 200));
  assert.match((await ada.ask("listing 12"))!.body, /item number 12/);
  const unlinked = (await ada.ask("my listings", null))!.body;
  assert.match(unlinked, /2 older not shown\./);
  assert.doesNotMatch(unlinked, /https?:/);
});

test("a number keeps pointing at the same item when others are added or removed", async () => {
  const ada = await person(phone(6));
  const first = await ada.add({ ...phoneFacts, name: "Camera" });
  await ada.add({ ...phoneFacts, name: "Lamp" });
  assert.match((await ada.ask("my listings"))!.body, /1\. Camera .*\n2\. Lamp /);
  await savePersonalItemDraft(db, ada.context, { name: "Chair" });
  assert.match((await ada.ask("listing 1"))!.body, /^Camera\n/);
  assert.match((await ada.ask("listing 3"))!.body, /^Chair\n/);
  await db.execute("UPDATE personal_web_submissions SET draft_until=now()-interval '1 second' WHERE reference=$1", [first]);
  assert.match((await ada.ask("listing 1"))!.body, /can’t find that one/);
  assert.match((await ada.ask("listing 2"))!.body, /^Lamp\n/);
  assert.match((await ada.ask("my listings"))!.body, /2\. Lamp .*\n3\. Chair /);
});

test("the longest names still send a native list, and the text fallback's replies work", async () => {
  const ada = await person(phone(7));
  const name = (i: number) => `${String.fromCharCode(96 + i)}${"x".repeat(79)}`;
  for (let i = 1; i <= 11; i++) await ada.add({ ...phoneFacts, name: name(i) });
  const list = (await ada.ask("my listings"))!;
  assert.ok(list.body.length <= L.body, String(list.body.length));
  assert.equal(presentPrivateReply("listing", list).interactive?.type, "list");
  const forced = presentPrivateReply("listing", { ...list, body: "x".repeat(L.body + 1) });
  assert.equal(forced.messageType, "text");
  const replies = [...forced.body!.matchAll(/“([^”]+)”/g)].map(match => match[1]!);
  assert.equal(replies.length, L.listRows);
  assert.ok((await ada.ask(replies[0]!))!.body.startsWith(name(2)));
  assert.ok((await ada.ask(`“${replies[0]}”`))!.body.startsWith(name(2)));
  assert.equal(await ada.ask("2. Buy milk"), undefined);
});

test("faults are always reported, including none and not yet answered", async () => {
  const ada = await person(phone(8));
  await ada.add({ ...phoneFacts, faults: [] });
  await ada.add({ ...phoneFacts, faults: ["Scratched back"] });
  await savePersonalItemDraft(db, ada.context, { name: "Chair" });
  assert.match((await ada.ask("listing 1"))!.body, /Faults: none\n/);
  assert.match((await ada.ask("listing 2"))!.body, /Faults: Scratched back\n/);
  const unanswered = (await ada.ask("listing 3"))!.body;
  assert.doesNotMatch(unanswered, /Faults:/);
  assert.match(unanswered, /Still needed: .*faults, even if there are none\./);
});
