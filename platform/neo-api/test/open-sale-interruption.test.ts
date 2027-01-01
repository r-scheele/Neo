// A sale that is not saved yet stays open while the person talks about something else.
import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { getOutboxCommand } from "../src/shared/durable-queue";
import { createOutboxWhatsAppProvider, deliverWhatsAppOutboxCommand, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { mockPaymentProvider } from "../src/shared/payments";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { DELIVERY_ADDRESS_FLOW_KEY, DELIVERY_ADDRESS_FLOW_VERSION } from "../src/shared/whatsapp-flow-contracts";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessagePayload } from "../src/shared/whatsapp-contracts";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });
let phones = 0;
const person = () => "+23480111195" + String(phones++).padStart(2, "0");
const SALE = "I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.";
const OUT_OF_DATE = /out of date/;
const photos: string[] = [];
let receiptOrder = 0;

async function send(phone: string, body: string, options: { tap?: boolean; image?: boolean; signIn?: boolean; queued?: boolean; event?: Partial<WhatsAppInboundWebhookEvent>; plan?: Partial<ConversationPlan> } = {}) {
  const eventId = randomUUID();
  const planner: ConversationPlanner = { ...mockConversationPlanner, ...(options.plan
    ? { plan: input => ({ ...(mockConversationPlanner.plan(input) as ConversationPlan), ...options.plan }) } : {}) };
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: alertRoute, body, rawPayload: {},
      messageType: options.tap ? "interactive" : options.image ? "image" : "text", media: options.image ? { kind: "image", id: eventId } : undefined, ...options.event },
    // Queued replies wait in the outbox, as they do in production, instead of being sent at once.
    ...(options.queued ? { provider: createOutboxWhatsAppProvider(db, mockWhatsAppProvider, { sourceEventId: eventId, aggregateId: phone, traceId: eventId }),
      inboxEvent: { id: eventId, occurredAt: new Date().toISOString(), receiptOrder: ++receiptOrder } } : {}),
    salePhoto: async (_tx, { media }) => { photos.push(media.id); return true; },
    conversationPlanner: planner, privateTurnsEnabled: true, savedRequestsEnabled: true, homesBrowseTenantId: "neo-homes",
    reminderDeliveryAvailable: async () => true, ownerEntry: async () => options.signIn === false ? undefined : "https://example.test/sell",
    identityHashSecret: "test-only-replay-key-of-enough-length", metaCatalogId: "catalog-1", addressFlowId: "flow-address", paymentFlowId: "flow-payment",
    paymentProvider: { ...mockPaymentProvider, name: "paystack" }, logisticsProvider: mockLogisticsProvider, appUrl: "https://example.test",
  });
  const payload = result.outboundMessage?.rawPayload as WhatsAppOutboundMessagePayload;
  const controls = payload?.interactive;
  const buttons = controls?.type === "button" ? controls.buttons : [];
  return { session: result.session, payload, sent: result.outboundMessage, text: result.outboundMessage?.body ?? "", id(title: string) {
    const button = buttons.find(b => b.title === title);
    assert.ok(button, `${title} in: ${result.outboundMessage?.body}`);
    return button.id;
  } };
}
const drafts = (phone: string) => db.query<{ price: number; state: string }>(
  `SELECT (i.facts->>'priceKobo')::int AS price, i.state FROM neo_personal_items i
   JOIN personal_web_submissions s ON s.reference = i.reference JOIN users u ON u.id = s.user_id WHERE u.phone_number = $1`, [phone]);

const SEARCH = { intent: "buyer_discovery", roleContext: "buyer", extractedEntities: { productQuery: "laptop" } } as Partial<ConversationPlan>;
const TALK = ["Hello", "How are you today?", "What is a good name for a cat?", "Thanks", "What can you do?"];
const OTHER = ["My listings", "I no want again", "Find me a laptop under 300k", "Where is my order?", "Browse categories", "Remind me in 2 hours to call Mum",
  "Find me a 2 bedroom flat in Tanke under 500k", "I want to speak to a human agent"];

for (const between of [...TALK, ...OTHER]) test(`the preview can still be saved after “${between}”`, async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  await send(phone, between);
  assert.match((await send(phone, preview.id("Save private draft"), { tap: true })).text, /Private draft · iPhone 13 .*350,000/);
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

for (const between of TALK) test(`a price change still reaches the sale after “${between}”`, async () => {
  const phone = person();
  const first = await send(phone, SALE);
  await send(phone, between);
  const revised = await send(phone, "Actually make it ₦330k.");
  assert.match(revised.text, /iPhone 13 .*330,000/);
  // The old preview shows the old price, so its button must not save.
  assert.match((await send(phone, first.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);
  await send(phone, between);
  await send(phone, revised.id("Save private draft"), { tap: true });
  await send(phone, between);
  assert.match((await send(phone, "Actually make it ₦320k.")).text, /320,000/);
  assert.deepEqual(await drafts(phone), [{ price: 32000000, state: "draft" }]);
});

test("a price said during a search is not taken as the sale's price", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  await send(phone, "Find me a laptop under 300k", { plan: SEARCH });
  await send(phone, "Thanks");
  assert.doesNotMatch((await send(phone, "Actually make it ₦330k.", { plan: SEARCH })).text, /iPhone/);
  await send(phone, preview.id("Save private draft"), { tap: true });
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
  // Using the sale again makes it the subject again.
  assert.match((await send(phone, "Actually make it ₦330k.")).text, /iPhone 13 .*330,000/);
});

for (const between of ["Hello", "I no want again", "My listings", "Remind me in 2 hours to call Mum", "Show my reminders",
  "Find me a 2 bedroom flat in Tanke under 500k"]) {
  test(`a photo does not answer the sale after “${between}”`, async () => {
    const phone = person();
    await send(phone, SALE);
    await send(phone, between);
    assert.match((await send(phone, "", { image: true })).text, /buy or sell/i);
  });
  test(`a bare yes does not answer the sale after “${between}”`, async () => {
    const phone = person();
    await send(phone, SALE);
    await send(phone, between);
    assert.doesNotMatch((await send(phone, "Yes")).text, /iPhone|listed|draft/i);
    assert.deepEqual(await drafts(phone), []);
  });
}

test("a bare cancel closes the sale after small talk, and asks when a reminder is waiting too", async () => {
  const phone = person();
  await send(phone, SALE);
  await send(phone, "Hello");
  assert.match((await send(phone, "Cancel")).text, /closed this prompt/);
  const both = person();
  await send(both, SALE);
  await send(both, "Remind me in 2 hours to call Mum");
  assert.match((await send(both, "Cancel")).text, /Which do you want to cancel/);
  // A search in between does not hide the sale from that question.
  const three = person();
  await send(three, SALE);
  await send(three, "Find me a laptop under 300k", { plan: SEARCH });
  await send(three, "Remind me in 2 hours to call Mum");
  assert.match((await send(three, "Cancel")).text, /Which do you want to cancel/);
});

test("a photo after the which-one-to-cancel question is not added to the sale", async () => {
  for (const saved of [true, false]) {
    const phone = person();
    const preview = await send(phone, SALE);
    if (saved) {
      const draft = await send(phone, preview.id("Save private draft"), { tap: true });
      assert.match((await send(phone, draft.id("Add photos"), { tap: true })).text, /Send one photo/);
    }
    await send(phone, "Remind me in 2 hours to call Mum");
    const question = await send(phone, "Cancel");
    assert.match(question.text, /Which do you want to cancel/);
    assert.match((await send(phone, "", { image: true })).text, /buy or sell/i);
    assert.deepEqual(photos, []);
    // Both answers to the question still work.
    assert.match((await send(phone, question.id("Cancel listing"), { tap: true })).text, saved ? /Discard this private draft/ : /closed this prompt/);
  }
});

for (const between of ["I want to speak to a human agent", "Find me a 2 bedroom flat in Tanke under 500k", "What are you doing for me?"])
test(`a loose price, area or cancel is not taken for the sale after “${between}”`, async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  await send(phone, between);
  assert.doesNotMatch((await send(phone, "Around Oke Odo")).text, /iPhone/);
  assert.doesNotMatch((await send(phone, "Actually make it ₦330k.")).text, /iPhone/);
  assert.doesNotMatch((await send(phone, "Cancel")).text, /closed this prompt/);
  await send(phone, preview.id("Save private draft"), { tap: true });
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("a saved request waiting for details and an open sale keep to their own answers", async () => {
  for (const tap of [true, false]) {
    const phone = person();
    const preview = await send(phone, SALE);
    const request = await send(phone, "Save request: shoes");
    const waiting = (session: typeof request.session) => (session.metadata as { savedRequestPrompt?: string }).savedRequestPrompt;
    assert.ok(waiting(request.session), request.text);
    const saved = await send(phone, tap ? preview.id("Save private draft") : "Save private draft", { tap });
    assert.match(saved.text, /Private draft · iPhone 13/);
    assert.equal(waiting(saved.session), waiting(request.session));
    // The sale was the last thing said, so its own question is answered first.
    const fault = await send(phone, "No faults");
    assert.match(fault.text, /Faults: none/);
    assert.equal(waiting(fault.session), waiting(request.session));
    const details = await send(phone, "Size 42, under 40k");
    assert.match(details.text, /shoes/i);
    assert.doesNotMatch(details.text, /iPhone/);
    assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
  }
});

test("an out-of-date sale button does not replace a reply that is still being sent", async () => {
  const phone = person();
  const old = await send(phone, SALE);
  await send(phone, "Actually make it ₦330k.");
  const delivered = async (reply: Awaited<ReturnType<typeof send>>) => (await deliverWhatsAppOutboxCommand(db,
    await getOutboxCommand<WhatsAppSendCommandPayload>(db, reply.sent!.providerMessageId!.replace(/^outbox:/, "")), mockWhatsAppProvider)).providerReference;
  const waiting = await send(phone, "Find me a laptop under 300k", { plan: SEARCH, queued: true });
  const tapped = await send(phone, old.id("Save private draft"), { tap: true, queued: true });
  assert.equal(tapped.sent, undefined);
  assert.doesNotMatch(await delivered(waiting), /^superseded:/);
  assert.deepEqual(await drafts(phone), []);
});

// A shop with one pair of shoes in stock, and a cart sent from its catalogue.
let shoes: Promise<string> | undefined;
async function createShoes() {
  const owner = await createUser(db, { phoneNumber: "+2348011119590", roles: ["merchant_owner"] });
  const pickup = await createAddress(db, { userId: owner.id, recipientName: "Shoes", phoneNumber: owner.phoneNumber, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Shoes", category: "fashion", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Shoes", slug: "sale-test-shoes", status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Black Loafer", category: "fashion", images: ["https://example.test/loafer.webp"], basePrice: 4_500_000 });
  const variant = await createProductVariant(db, { productId: product.id, sku: "LOAFER-42", name: "Black / 42", attributes: { size: "42" }, price: 4_500_000, initialStock: 2 });
  await publishProduct(db, product.id);
  const at = new Date().toISOString();
  await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at)
    VALUES ($1, 'catalog-1', $2, 'fingerprint', 'synced', $3, $3, $3)`, [variant.id, variant.sku, at]);
  return variant.sku;
}
async function startCheckout(phone: string, queued = false) {
  const retailerId = await (shoes ??= createShoes());
  await send(phone, "Black loafer size 42", { plan: { ...SEARCH, extractedEntities: { productQuery: "black loafer" } } });
  const cart = await send(phone, "catalog order", { queued, event: { messageType: "order", catalogOrder: { catalogId: "catalog-1", items: [{ retailerId, quantity: 1 }] } } });
  assert.equal(cart.session.state, "buyer_order_address_pending");
  return cart;
}

test("sale buttons and labels work during a real checkout, which then carries on", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  const cart = await startCheckout(phone);
  // Everything the checkout holds, except when it was last touched.
  const checkout = async () => ({
    session: (await db.query<{ state: string; metadata_json: string }>("SELECT state, metadata_json FROM chat_sessions WHERE id = $1", [cart.session.id]))
      .map(row => { const { buyerDiscovery, commerceState } = JSON.parse(row.metadata_json, (key, value) => key === "updatedAt" ? undefined : value); return { state: row.state, buyerDiscovery, commerceState }; }),
    cart: await db.query("SELECT c.id, c.status, i.product_variant_id, i.quantity FROM carts c JOIN cart_items i ON i.cart_id = c.id ORDER BY i.id"),
    actions: await db.query("SELECT id, status, payload_digest FROM pending_actions ORDER BY id"),
  });
  const waiting = await checkout();
  const saved = await send(phone, preview.id("Save private draft"), { tap: true });
  assert.match(saved.text, /Private draft · iPhone 13/);
  assert.deepEqual(await checkout(), waiting);
  // The typed label does what the button does.
  assert.match((await send(phone, "Review listing")).text, /sell\/items\//);
  assert.deepEqual(await checkout(), waiting);

  const form = (cart.payload.interactive as unknown as { flowToken: string; screen: string });
  const addressed = await send(phone, "flow completed", { event: { messageType: "interactive", flowResponse: {
    flow_type: DELIVERY_ADDRESS_FLOW_KEY, flow_version: DELIVERY_ADDRESS_FLOW_VERSION, screen: form.screen, flow_token: form.flowToken,
    recipient_name: "Ada Nwosu", line1: "1 Admiralty Way", city: "Lekki", state: "Lagos", landmark: "Near the mall" } } });
  assert.equal(addressed.session.state, "buyer_payment_method_pending");
  const paying = await checkout();
  assert.equal(paying.actions.length, 1);
  assert.match((await send(phone, "Cancel listing")).text, /Discard this private draft/);
  assert.deepEqual(await checkout(), paying);
  // Anything else typed belongs to the checkout, not the sale.
  await send(phone, "Actually make it ₦330k.");
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("a sale button tapped before the checkout question went out does not lose that question", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  const cart = await startCheckout(phone, true);
  const saved = await send(phone, preview.id("Save private draft"), { tap: true, queued: true });
  assert.match(saved.text, /Private draft · iPhone 13/);
  assert.equal(saved.session.state, "buyer_order_address_pending");
  const queue = await db.query<{ id: string }>(
    "SELECT c.id FROM outbox_commands c JOIN message_events m ON m.provider_message_id = 'outbox:' || c.id WHERE m.chat_session_id = $1 ORDER BY m.created_at, m.id", [cart.session.id]);
  const sent: WhatsAppSendCommandPayload["message"][] = [];
  for (const { id } of queue) {
    const command = await getOutboxCommand<WhatsAppSendCommandPayload>(db, id);
    if (!(await deliverWhatsAppOutboxCommand(db, command, mockWhatsAppProvider)).providerReference.startsWith("superseded:")) sent.push(command.payload.message);
  }
  // The saved draft first, then the same address form, once.
  assert.equal(sent.length, 2);
  assert.match(JSON.stringify(sent[0]), /Private draft · iPhone 13/);
  const form = sent[1]!.interactive as unknown as { flowToken: string; screen: string };
  assert.ok(form.flowToken);
  const addressed = await send(phone, "flow completed", { event: { messageType: "interactive", flowResponse: {
    flow_type: DELIVERY_ADDRESS_FLOW_KEY, flow_version: DELIVERY_ADDRESS_FLOW_VERSION, screen: form.screen, flow_token: form.flowToken,
    recipient_name: "Ada Nwosu", line1: "1 Admiralty Way", city: "Lekki", state: "Lagos", landmark: "Near the mall" } } });
  assert.equal(addressed.session.state, "buyer_payment_method_pending");
});

test("a bare cancel at a checkout step leaves the sale and the reminder alone", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  await send(phone, "Remind me in 2 hours to call Mum");
  const reviews = () => db.query<{ status: string }>("SELECT id, status FROM platform_pending_confirmations ORDER BY id");
  await startCheckout(phone);
  const carts = () => db.query("SELECT c.id, c.status, i.quantity FROM carts c JOIN cart_items i ON i.cart_id = c.id ORDER BY i.id");
  const before = { reviews: await reviews(), carts: await carts() };
  assert.ok(before.reviews.some(review => review.status === "awaiting_confirmation"), JSON.stringify(before.reviews));
  // It answers the checkout step only, which it leaves. Nothing else closes.
  const cancelled = await send(phone, "Cancel");
  assert.notEqual(cancelled.session.state, "buyer_order_address_pending");
  assert.deepEqual({ reviews: await reviews(), carts: await carts() }, before);
  // With no step waiting, the next one asks which of the two is meant.
  assert.match((await send(phone, "Cancel")).text, /Which do you want to cancel/);
  await send(phone, preview.id("Save private draft"), { tap: true });
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("a photo after an out-of-date notice is not added to the sale", async () => {
  const phone = person();
  const draft = await send(phone, (await send(phone, SALE)).id("Save private draft"), { tap: true });
  await send(phone, draft.id("Add photos"), { tap: true });
  assert.match((await send(phone, draft.id("Review listing"), { tap: true })).text, OUT_OF_DATE);
  assert.match((await send(phone, "", { image: true })).text, /buy or sell/i);
  assert.deepEqual(photos, []);
  // The sale itself is still open.
  assert.match((await send(phone, "Actually make it ₦330k.")).text, /Private draft · iPhone 13 .*330,000/);
});

test("a cancel said while sign-in is down still closes the preview", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  await send(phone, "Hello");
  assert.match((await send(phone, preview.id("Cancel listing"), { tap: true, signIn: false })).text, /closed this prompt/);
  assert.match((await send(phone, preview.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);
  assert.deepEqual(await drafts(phone), []);
});

test("cancelling, replacing and time still close an interrupted sale", async t => {
  const cancelled = person();
  const first = await send(cancelled, SALE);
  await send(cancelled, "Hello");
  assert.match((await send(cancelled, "Cancel listing")).text, /closed this prompt/);
  assert.match((await send(cancelled, first.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);

  const tapped = person();
  const second = await send(tapped, SALE);
  await send(tapped, "Hello");
  assert.match((await send(tapped, second.id("Cancel listing"), { tap: true })).text, /closed this prompt/);

  const replaced = person();
  const old = await send(replaced, SALE);
  await send(replaced, "Hello");
  await send(replaced, "I want to sell my laptop for ₦220,000.");
  assert.match((await send(replaced, old.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);

  const late = person(), inTime = person();
  const stale = await send(late, SALE), current = await send(inTime, SALE);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  // Chatting does not extend the 30 minutes the preview was given.
  for (const minutes of [10, 20, 29]) {
    t.mock.timers.setTime(start + minutes * 60_000);
    for (const phone of [late, inTime]) await send(phone, "Hello");
  }
  assert.match((await send(inTime, current.id("Save private draft"), { tap: true })).text, /Private draft · iPhone 13/);
  t.mock.timers.setTime(start + 31 * 60_000);
  assert.match((await send(late, stale.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);

  for (const phone of [cancelled, tapped, replaced, late]) assert.deepEqual(await drafts(phone), []);
});

test("a save that failed because sign-in was down can be tried again", async () => {
  const phone = person();
  const save = (await send(phone, SALE)).id("Save private draft");
  assert.match((await send(phone, save, { tap: true, signIn: false })).text, /couldn’t save this draft/);
  assert.deepEqual(await drafts(phone), []);
  assert.match((await send(phone, save, { tap: true })).text, /Private draft · iPhone 13/);
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("another person cannot use the button of an interrupted sale", async () => {
  const owner = person(), other = person();
  const preview = await send(owner, SALE);
  await send(owner, "Hello");
  await send(other, "Hello");
  assert.match((await send(other, preview.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);
  assert.deepEqual([...await drafts(owner), ...await drafts(other)], []);
});
