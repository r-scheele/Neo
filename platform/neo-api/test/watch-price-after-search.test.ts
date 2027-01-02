import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });
const channelRoute = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;

// The scripted planner reads “find <item>” as a shopping search for that item. Tests name what it returns otherwise.
const read = new Map<string, Partial<ConversationPlan>>();
const planner: ConversationPlanner = {
  ...mockConversationPlanner,
  plan: async (input: Parameters<ConversationPlanner["plan"]>[0]) => {
    const named = /^find (?:me )?(?:an? )?(.+)$/i.exec(input.body ?? "")?.[1];
    return { ...await mockConversationPlanner.plan(input), intent: "buyer_discovery" as const, roleContext: "buyer" as const,
      conversationalAct: "task" as const, confidence: 0.9, needsClarification: false,
      extractedEntities: named ? { productQuery: named } : {}, ...read.get(input.body ?? "") } as unknown as ConversationPlan;
  },
  checkReply: async () => ({ verdict: "approve" }) as never,
  converse: async () => "Here is a chat answer.",
  assist: async () => ({ reply: "I found some: https://shop.example/item-111.html", toolsUsed: ["web_search" as const], sourceUrls: ["https://shop.example/item-111.html"], latencyMs: 1 }),
};
const provider = Object.assign({}, mockWhatsAppProvider, { downloadMedia: async () => ({ contentType: "image/jpeg", data: Buffer.from("x") }) });

let numbers = 22999000;
const phone = () => `+23480${numbers++}`;
async function send(body: string | undefined, from: string, messageType: "text" | "image" | "interactive" = "text", alerts = false, forwarded = false, priceAlertsAvailable = false) {
  const eventId = randomUUID();
  return (await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: from, channelRoute, body, messageType, rawPayload: {}, forwarded,
      ...(messageType === "image" ? { media: { id: "media-1", kind: "image" as const } } : {}) },
    provider, conversationPlanner: planner, privateTurnsEnabled: true, commerceEnabled: true, assistantToolsEnabled: true, savedRequestsEnabled: true, itemAlertsAvailable: alerts, priceAlertsAvailable, homesBrowseTenantId: "neo-homes",
  })).outboundMessage as any;
}
const text = (message: any) => String(message?.body);
const buttons = (message: any) => (message?.rawPayload?.interactive?.buttons ?? []) as { id: string; title: string }[];
const press = async (from: string, shown: any, title: string, alerts = false) => {
  const button = buttons(shown).find((item) => item.title === title);
  assert.ok(button, `${title} in ${text(shown)}`);
  return await send(button.id, from, "interactive", alerts);
};
const requests = (from: string) => db.query<{ requirements: { product?: string }; state: string }>(
  "SELECT r.requirements, r.state FROM neo_demand_requests r JOIN users u ON u.id = r.participant_id WHERE u.phone_number = $1", [from]);
const watch = (from: string, alerts = false) => send("Watch the price for me.", from, "text", alerts);
async function chat(...messages: string[]) {
  const from = phone();
  await send("Hi Neo", from);
  for (const message of messages) await send(message, from);
  return from;
}

test("the planner's product is offered, reviewed and confirmed, with nothing filled in or watched", async () => {
  read.set("find cheaper ones", { extractedEntities: { productQuery: "black sneakers" } });
  const from = await chat("find black sneakers", "find cheaper ones");
  const offered = await watch(from);
  assert.match(text(offered), /can’t watch the price on that page/);
  assert.match(text(offered), /black sneakers/);
  assert.equal((await requests(from)).length, 0, "nothing before the tap");
  const review = await press(from, offered, "Save request");
  assert.match(text(review), /Still needed/);
  assert.deepEqual((await requests(from))[0]!.requirements, { notify: "none", product: "black sneakers" }, "only the product is in the draft");
  const ready = await send("new, anywhere, at most ₦30,000", from);
  const saved = await press(from, ready, "Confirm");
  assert.match(text(saved), /Saved privately/);
  const [request, ...others] = await requests(from);
  assert.equal(others.length, 0);
  assert.equal(request!.requirements.product, "black sneakers");
  assert.equal((await db.queryOne<{ n: number }>(
    "SELECT count(*)::int n FROM neo_notification_permissions p JOIN users u ON u.id = p.participant_id WHERE u.phone_number = $1 AND p.granted", [from]))!.n, 0);
});

test("ordinary named products are offered as named", async () => {
  for (const item of ["Nike Air Force One sneakers", "Xbox One", "bedroom furniture", "flat iron", "house slippers", "all in one printer"]) {
    read.set(`find ${item}`, { purpose: "answer", extractedEntities: { productQuery: item } });
    const offered = await watch(await chat(`find ${item}`));
    assert.match(text(offered), new RegExp(item), text(offered));
    assert.ok(buttons(offered).some((button) => button.title === "Save request"), item);
  }
});

test("a photo then cheaper ones asks which item, and the answer is reviewed and confirmed", async () => {
  const from = phone();
  await send("Hi Neo", from);
  await send(undefined, from, "image");
  await send("find cheaper ones", from);
  read.set("find cheaper ones", {});
  read.set("show me cheaper ones", {});
  await send("show me cheaper ones", from);
  const asked = await watch(from);
  assert.match(text(asked), /Which item should I save a request for\?/);
  assert.equal(buttons(asked).length, 0);
  assert.equal((await requests(from)).length, 0);
  const review = await send("Save request: black sneakers, new, anywhere, at most ₦30,000", from);
  assert.match(text(await press(from, review, "Confirm")), /Saved privately/);
  assert.equal((await requests(from)).length, 1);
});

test("a home search is never offered as an item", async () => {
  read.set("find me a self contain in Yaba", { extractedEntities: { productQuery: "self contain in Yaba" } });
  read.set("find a 2 bedroom apartment", { extractedEntities: { productQuery: "2 bedroom apartment" } });
  read.set("any cheaper home", { extractedEntities: { productQuery: "home" } });
  read.set("find me somewhere to stay", { intent: "unknown", extractedEntities: {} });
  read.set("find me a self con in Yaba", { extractedEntities: { productQuery: "self con" } });
  read.set("find a 3 bedroom duplex", { extractedEntities: {} });
  read.set("find me a cheap self con in Yaba", { extractedEntities: { productQuery: "cheap self con in Yaba" } });
  read.set("find a furnished self contain near Unilag", { extractedEntities: {} });
  for (const messages of [["find me a self contain in Yaba"], ["find a 2 bedroom apartment"], ["any cheaper home"], ["find me somewhere to stay"], ["find me a self con in Yaba"], ["find a 3 bedroom duplex"], ["find me a cheap self con in Yaba"], ["find a furnished self contain near Unilag"]]) {
    const from = await chat(...messages);
    const answered = await watch(from);
    assert.doesNotMatch(text(answered), /Which item|private request/, messages[0]);
    assert.equal(buttons(answered).length, 0, messages[0]);
    assert.equal((await requests(from)).length, 0);
  }
});

test("an unclear message, a forwarded one or no search at all offers nothing", async () => {
  read.set("that thing", { understood: false } as Partial<ConversationPlan>);
  const unclear = await chat("find black sneakers", "that thing");
  const forwarded = await chat();
  await send("find black sneakers", forwarded, "text", false, true);
  for (const from of [unclear, forwarded, await chat()]) {
    const answered = await watch(from);
    assert.equal(buttons(answered).length, 0, text(answered));
    assert.doesNotMatch(text(answered), /private request/);
  }
  const own = await chat("find black sneakers");
  assert.equal(buttons(await send("Watch the price for me.", own, "text", false, true)).length, 0);
});

test("after a web answer, an item selected earlier is not what gets watched", async () => {
  const owner = await createUser(db, { phoneNumber: phone(), roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Kuli Shop", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Kuli Shop", slug: `watch-${randomUUID()}`, status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Kuli Sneakers", category: "fashion", basePrice: 3_000_000 });
  const variant = await createProductVariant(db, { productId: product.id, sku: randomUUID(), name: "42", price: 3_000_000, initialStock: 5 });
  await publishProduct(db, product.id);
  const from = await chat("find black sneakers");
  await db.execute(`UPDATE chat_sessions SET metadata_json = jsonb_set(metadata_json::jsonb, '{buyerDiscovery}', $2::jsonb)::text
    WHERE phone_number = $1`, [from, JSON.stringify({ step: "results", selectedVariantId: variant.id })]);
  const asked = await send("Watch the price", from, "text", false, false, true);
  assert.match(text(asked), /Save request|private request/i);
  assert.ok(!buttons(asked).some((item) => item.title === "Watch price"), text(asked));
});

test("a short stay read as chat gets a web answer and no offer; things for a hotel are still items", async () => {
  read.set("find me a short let in Lekki", { intent: "unknown", purpose: "answer", conversationalAct: "chat", extractedEntities: {} });
  const stay = await chat("find me a short let in Lekki");
  const asked = await watch(stay);
  assert.equal(buttons(asked).length, 0, text(asked));
  assert.doesNotMatch(text(asked), /Which item|private request/);
  const hotel = await chat("find hotel bedsheets");
  assert.match(text(await watch(hotel)), /private request[^]*hotel bedsheets|hotel bedsheets/);
});

test("the photo Find similar button asks which item", async () => {
  const from = await chat();
  const linked = await press(from, await send(undefined, from, "image"), "Find similar");
  assert.match(text(linked), /https:/);
  const asked = await watch(from);
  assert.match(text(asked), /Which item should I save a request for\?/);
  assert.equal(buttons(asked).length, 0);
});

test("an answer that was never sent offers nothing", async () => {
  for (const reference of ["outbox:queued", "superseded:old"]) {
    const from = await chat("find black sneakers");
    await db.execute(`UPDATE message_events SET provider_message_id = $2 || ':' || id WHERE parsed_intent LIKE '%searched:%'
      AND chat_session_id IN (SELECT id FROM chat_sessions WHERE phone_number = $1)`, [from, reference]);
    const answered = await watch(from);
    assert.equal(buttons(answered).length, 0, reference);
    assert.doesNotMatch(text(answered), /private request|Which item/, reference);
  }
});

test("only the owner's current button saves", async () => {
  const from = await chat("find black sneakers");
  const offered = await watch(from);
  const [button] = buttons(offered);
  const other = await chat("find red sandals");
  await send(button!.id, other, "interactive");
  await send("find red sandals", from);
  const stale = await send(button!.id, from, "interactive");
  assert.doesNotMatch(text(stale), /Private request, not saved yet/);
  assert.equal((await requests(from)).length + (await requests(other)).length, 0);
});

test("with match alerts open, the confirmed request offers the alert as a separate choice", async () => {
  const from = await chat("find black sneakers");
  const offered = await watch(from, true);
  assert.match(text(offered), /can’t watch the price of one particular item/);
  await press(from, offered, "Save request", true);
  const ready = await send("new, anywhere, at most ₦30,000", from, "text", true);
  const saved = await press(from, ready, "Confirm", true);
  assert.match(text(saved), /Alerts are separate and off until you turn them on/);
  const disclosed = await press(from, saved, "Tell me at once", true);
  assert.match(text(await press(from, disclosed, "Turn on alerts", true)), /Alerts are on/);
});

test("an open home changes nothing for a price watch that the planner could not read", async () => {
  read.set("I need a two bedroom flat", { intent: "unknown", conversationalAct: "chat", purpose: "start_home", extractedEntities: { size: "two bedroom flat" } });
  const from = phone();
  assert.match(text(await send("I need a two bedroom flat", from)), /So far I have: two bedroom flat/);
  await send("find black sneakers", from);
  read.set("Watch the price for me.", { unclear: true, clarificationQuestion: "Which one do you mean?" });
  try {
    const offered = await watch(from);
    assert.match(text(offered), /black sneakers/);
    assert.ok(buttons(offered).some(button => button.title === "Save request"));
  } finally { read.delete("Watch the price for me."); }
});
