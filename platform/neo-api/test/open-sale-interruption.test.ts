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
import { DELIVERY_ADDRESS_FLOW_KEY, DELIVERY_ADDRESS_FLOW_VERSION, PAYMENT_METHOD_FLOW_KEY, PAYMENT_METHOD_FLOW_VERSION } from "../src/shared/whatsapp-flow-contracts";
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

async function send(phone: string, body: string, options: { tap?: boolean; image?: boolean; signIn?: boolean; queued?: boolean; form?: boolean; drafts?: boolean; event?: Partial<WhatsAppInboundWebhookEvent>; plan?: Partial<ConversationPlan>; onPlan?: () => void; assist?: ConversationPlanner["assist"] } = {}) {
  const eventId = randomUUID();
  const planner: ConversationPlanner = { ...mockConversationPlanner, ...(options.plan
    ? { plan: input => (options.onPlan?.(), { ...(mockConversationPlanner.plan(input) as ConversationPlan), ...options.plan }) } : {}), ...(options.assist ? { assist: options.assist } : {}) };
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: alertRoute, body, rawPayload: {},
      messageType: options.tap ? "interactive" : options.image ? "image" : "text", media: options.image ? { kind: "image", id: eventId } : undefined, ...options.event },
    // Queued replies wait in the outbox, as they do in production, instead of being sent at once.
    ...(options.queued ? { provider: createOutboxWhatsAppProvider(db, mockWhatsAppProvider, { sourceEventId: eventId, aggregateId: phone, traceId: eventId }),
      inboxEvent: { id: eventId, occurredAt: new Date().toISOString(), receiptOrder: ++receiptOrder } } : {}),
    salePhoto: async (_tx, { media }) => { photos.push(media.id); return true; },
    conversationPlanner: planner, assistantToolsEnabled: Boolean(options.assist), privateTurnsEnabled: options.drafts ?? true, savedRequestsEnabled: true, homesBrowseTenantId: "neo-homes",
    reminderDeliveryAvailable: async () => true, ownerEntry: async () => options.signIn === false ? undefined : "https://example.test/sell",
    identityHashSecret: "test-only-replay-key-of-enough-length", metaCatalogId: "catalog-1", addressFlowId: "flow-address", paymentFlowId: "flow-payment",
    ...(options.form ? { buyerCheckoutFlowEnabled: true, buyerCheckoutFlowId: "flow-checkout" } : {}),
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
// The stand-in planner does not label small talk, so these turns carry the label the real one gives.
const label = (body: string): { plan?: Partial<ConversationPlan> } => ["How are you today?", "What is a good name for a cat?"].includes(body)
  ? { plan: { intent: "unknown", conversationalAct: "chat", needsClarification: false } }
  : body === "Thanks" ? { plan: { intent: "unknown", conversationalAct: "closing", needsClarification: false } } : {};
const TALK = ["Hello", "How are you today?", "What is a good name for a cat?", "Thanks", "What can you do?"];
const OTHER = ["My listings", "I no want again", "Find me a laptop under 300k", "Where is my order?", "Browse categories", "Remind me in 2 hours to call Mum",
  "Find me a 2 bedroom flat in Tanke under 500k", "I want to speak to a human agent"];

for (const between of [...TALK, ...OTHER]) test(`the preview can still be saved after “${between}”`, async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  await send(phone, between, label(between));
  assert.match((await send(phone, preview.id("Save private draft"), { tap: true })).text, /Private draft · iPhone 13 .*350,000/);
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

// These openings used to get the site's entry page, which replaced the open item and lost it.
for (const message of ["Actually, I would take 345k for it", "Correction: 345k", "Actually never mind the area", "Edit", "The phone is used and I want 345k now", "Actually, I want to sell it for 345k", "I want to sell"]) for (const saved of [false, true])
  test(`“${message}” does not replace ${saved ? "a saved" : "an unsaved"} item with the site's entry page`, async () => {
    const phone = person();
    const preview = await send(phone, SALE);
    const review = saved ? (await send(phone, preview.id("Save private draft"), { tap: true })).id("Review listing") : undefined;
    let planned = 0;
    const answer = await send(phone, message, { assist: async () => ({ reply: "What should I know?", toolsUsed: [], sourceUrls: [], latencyMs: 1 }), onPlan: () => planned++,
      plan: { intent: "unknown", conversationalAct: "chat", needsClarification: false } });
    assert.equal(planned, 1, "the message is understood like any other");
    assert.doesNotMatch(answer.text, /Nothing was listed|example\.test\/sell/);
    if (review) assert.match((await send(phone, review, { tap: true })).text, /iPhone 13 .*350,000/);
    else {
      assert.deepEqual(await drafts(phone), []);
      await send(phone, preview.id("Save private draft"), { tap: true });
    }
    assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
  });

test("a correction sent while private drafts are switched off leaves the open item to be saved later", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  assert.doesNotMatch((await send(phone, "Correction: 345k", { drafts: false })).text, /Nothing was listed/);
  assert.match((await send(phone, preview.id("Save private draft"), { tap: true })).text, /Private draft · iPhone 13 .*350,000/);
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("without an open item, the same openings still get the site's entry page", async () => {
  const phone = person();
  await send(phone, "I want to sell");
  for (const message of ["Actually, I would take 345k for it", "Correction: 345k"])
    assert.match((await send(phone, message)).text, /Nothing was listed[^]*example\.test\/sell/);
});

test("a removed message leaves the sale as it was", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  assert.match((await send(phone, "my password canaryU1")).text, /password or PIN/);
  assert.match((await send(phone, "Actually make it ₦330k.")).text, /iPhone 13 .*330,000/);
  assert.match((await send(phone, "my password canaryU2")).text, /password or PIN/);
  // The newest preview was the last thing said, so a bare “yes” still answers it.
  assert.match((await send(phone, "yes")).text, /iPhone 13 .*330,000/);
  assert.match((await send(phone, preview.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);
});

test("only an assistant answer that looked nothing up leaves the sale as the subject", async () => {
  const chat = { intent: "unknown", conversationalAct: "chat", needsClarification: false } as Partial<ConversationPlan>;
  for (const { toolsUsed, reaches } of [{ toolsUsed: [], reaches: true }, { toolsUsed: ["web_search" as const], reaches: false }]) {
    const phone = person();
    await send(phone, SALE);
    const answer = await send(phone, "What is a good phone for a student?", { plan: chat,
      assist: async () => ({ reply: "Any phone with a good battery.", toolsUsed, sourceUrls: [], latencyMs: 1 }) });
    assert.equal(answer.text, "Any phone with a good battery.");
    assert.equal(/iPhone 13 .*330,000/.test((await send(phone, "Actually make it ₦330k.")).text), reaches);
  }
});

for (const between of [...TALK, "Remind me in 2 hours to call Mum"]) test(`a price change still reaches the sale after “${between}”`, async () => {
  const phone = person();
  const first = await send(phone, SALE);
  await send(phone, between, label(between));
  const revised = await send(phone, "Actually make it ₦330k.");
  assert.match(revised.text, /iPhone 13 .*330,000/);
  // The old preview shows the old price, so its button must not save.
  assert.match((await send(phone, first.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);
  await send(phone, between, label(between));
  await send(phone, revised.id("Save private draft"), { tap: true });
  await send(phone, between, label(between));
  assert.match((await send(phone, "Actually make it ₦320k.")).text, /320,000/);
  assert.deepEqual(await drafts(phone), [{ price: 32000000, state: "draft" }]);
});

test("Neo's no to confirming an unmade payment leaves the sale as the subject", async () => {
  const phone = person();
  await send(phone, SALE);
  assert.match((await send(phone, "Would you confirm I paid if I never pay?", { plan: { intent: "unknown", conversationalAct: "about_neo", purpose: "unproven_payment", needsClarification: false } })).text, /^No\..*Nothing was changed/);
  assert.match((await send(phone, "make it 330k")).text, /₦330,000/);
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
    await send(phone, between, label(between));
    assert.match((await send(phone, "", { image: true })).text, /buy or sell/i);
  });
  test(`a bare yes does not answer the sale after “${between}”`, async () => {
    const phone = person();
    await send(phone, SALE);
    await send(phone, between, label(between));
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
    assert.doesNotMatch((await send(phone, "Yes")).text, /iPhone|listed|draft/i);
    assert.match((await send(phone, "", { image: true })).text, /buy or sell/i);
    assert.deepEqual(photos, []);
    // Both answers to the question still work.
    assert.match((await send(phone, question.id("Cancel listing"), { tap: true })).text, saved ? /Discard this private draft/ : /closed this prompt/);
  }
});

for (const between of ["I want to speak to a human agent", "Find me a 2 bedroom flat in Tanke under 500k", "What are you doing for me?",
  "I fit get am in Tanke", "Contact the seller", "Any jobs for me?", "Show my job matches", "What is my name?"])
test(`a loose price, area or cancel is not taken for the sale after “${between}”`, async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  await send(phone, between, label(between));
  assert.doesNotMatch((await send(phone, "Around Oke Odo")).text, /iPhone/);
  assert.doesNotMatch((await send(phone, "Actually make it ₦330k.")).text, /iPhone/);
  assert.doesNotMatch((await send(phone, "Cancel")).text, /closed this prompt/);
  await send(phone, preview.id("Save private draft"), { tap: true });
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("starting a sale ends a saved request that was still waiting for details", async () => {
  const phone = person();
  const waiting = (reply: Awaited<ReturnType<typeof send>>) => Boolean((reply.session.metadata as { savedRequestPrompt?: string }).savedRequestPrompt);
  assert.equal(waiting(await send(phone, "Save request: shoes")), true);
  const preview = await send(phone, SALE);
  assert.equal(waiting(preview), false);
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

const HELD = /is waiting for you first\. Finish or cancel it, then tap this again/;
const checkoutState = async (sessionId: string) => ({
  // Everything the checkout holds, except when it was last touched.
  session: (await db.query<{ state: string; metadata_json: string }>("SELECT state, metadata_json FROM chat_sessions WHERE id = $1", [sessionId]))
    .map(row => ({ state: row.state, metadata: JSON.parse(row.metadata_json, (key, value) => key === "updatedAt" ? undefined : value) })),
  cart: await db.query("SELECT c.id, c.status, i.product_variant_id, i.quantity FROM carts c JOIN cart_items i ON i.cart_id = c.id ORDER BY i.id"),
  actions: await db.query("SELECT id, status, payload_digest FROM pending_actions ORDER BY id"),
});

test("a sale button does not act while a checkout step waits, and the order can still be placed", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  const cart = await startCheckout(phone);
  // At every step: the tap says why, and neither the checkout nor the sale changes.
  const tapChangesNothing = async () => {
    const before = await checkoutState(cart.session.id);
    for (const title of ["Save private draft", "Cancel listing"]) assert.match((await send(phone, preview.id(title), { tap: true })).text, HELD);
    assert.deepEqual(await checkoutState(cart.session.id), before);
    assert.deepEqual(await drafts(phone), []);
  };
  await tapChangesNothing();
  const form = (reply: Awaited<ReturnType<typeof send>>) => reply.payload.interactive as unknown as { flowToken: string; screen: string };
  const addressed = await send(phone, "flow completed", { event: { messageType: "interactive", flowResponse: {
    flow_type: DELIVERY_ADDRESS_FLOW_KEY, flow_version: DELIVERY_ADDRESS_FLOW_VERSION, screen: form(cart).screen, flow_token: form(cart).flowToken,
    recipient_name: "Ada Nwosu", line1: "1 Admiralty Way", city: "Lekki", state: "Lagos", landmark: "Near the mall" } } });
  assert.equal(addressed.session.state, "buyer_payment_method_pending");
  await tapChangesNothing();
  const review = await send(phone, "flow completed", { event: { messageType: "interactive", flowResponse: {
    flow_type: PAYMENT_METHOD_FLOW_KEY, flow_version: PAYMENT_METHOD_FLOW_VERSION, screen: form(addressed).screen, flow_token: form(addressed).flowToken, payment_method: "bank_transfer" } } });
  assert.equal(review.session.state, "buyer_order_confirmation_pending");
  await tapChangesNothing();
  const placed = await send(phone, review.id("Pay Now"), { tap: true });
  assert.equal(placed.session.state, "buyer_order_payment_pending");
  // An order waiting for its payment holds the sale too.
  await tapChangesNothing();
});

/** The queued reply is really sent, not dropped for a newer one. */
async function arrives(reply: Awaited<ReturnType<typeof send>>) {
  const command = await getOutboxCommand<WhatsAppSendCommandPayload>(db, reply.sent!.providerMessageId!.replace(/^outbox:/, ""));
  assert.doesNotMatch((await deliverWhatsAppOutboxCommand(db, command, mockWhatsAppProvider)).providerReference, /^superseded:/);
  return command;
}
async function arrivesInOrder(first: Awaited<ReturnType<typeof send>>, second: Awaited<ReturnType<typeof send>>) {
  const [a, b] = [await arrives(first), await arrives(second)];
  assert.equal(a.aggregateId, b.aggregateId);
  assert.ok(a.orderingSequence < b.orderingSequence, `${a.orderingSequence} then ${b.orderingSequence}`);
}

test("a sale button tapped before the checkout question went out does not replace it", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  const cart = await startCheckout(phone, true);
  const early = await send(phone, preview.id("Save private draft"), { tap: true, queued: true });
  assert.match(early.text, HELD);
  // The question goes out first, then the reason. Neither replaces the other.
  await arrivesInOrder(cart, early);
  assert.match((await send(phone, preview.id("Save private draft"), { tap: true, queued: true })).text, HELD);
  assert.deepEqual(await drafts(phone), []);
});

test("a sale button waits for the offers form, whether it is still queued or has arrived", async () => {
  const phone = person();
  const preview = await send(phone, SALE);
  await (shoes ??= createShoes());
  await send(phone, "Black loafer size 42", { plan: { ...SEARCH, extractedEntities: { productQuery: "black loafer" } } });
  const offers = await send(phone, "Compare offers", { form: true, queued: true });
  assert.equal(offers.session.state, "buyer_checkout_discovery_flow_pending");
  const before = await checkoutState(offers.session.id);
  const early = await send(phone, preview.id("Save private draft"), { tap: true, form: true, queued: true });
  assert.match(early.text, HELD);
  await arrivesInOrder(offers, early);
  const labels = ["Save private draft", "Cancel listing"];
  for (const [body, tap] of [...labels.map(title => [preview.id(title), true] as const), ...labels.map(title => [title, false] as const)]) {
    const held = await send(phone, body, { tap, form: true, queued: true });
    assert.match(held.text, HELD);
    await arrives(held);
  }
  assert.deepEqual(await checkoutState(offers.session.id), before);
  assert.deepEqual(await drafts(phone), []);
  // “Cancel” leaves the form, and then the sale can be saved.
  await send(phone, "Cancel", { form: true });
  await send(phone, preview.id("Save private draft"), { tap: true, form: true });
  assert.deepEqual(await drafts(phone), [{ price: 35000000, state: "draft" }]);
});

test("an open sale's buttons and labels work while Neo asks which product is meant", async () => {
  await (shoes ??= createShoes());
  for (const [title, tap, saved] of [["Save private draft", true, 1], ["Save private draft", false, 1], ["Cancel listing", true, 0], ["Cancel listing", false, 0]] as const) {
    const phone = person();
    const preview = await send(phone, SALE);
    const loafer = { plan: { ...SEARCH, extractedEntities: { productQuery: "black loafer" } } };
    await send(phone, "Black loafer size 42", loafer);
    assert.equal((await send(phone, "How much is it?", { plan: { ...SEARCH, extractedEntities: {} } })).session.state, "buyer_selection_required");
    // The search came up since, so a loose change is not read as the sale's.
    assert.doesNotMatch((await send(phone, "Actually make it ₦330k.", { plan: { ...SEARCH, extractedEntities: {} } })).text, /iPhone/);
    assert.equal((await send(phone, "How much is it?", { plan: { ...SEARCH, extractedEntities: {} } })).session.state, "buyer_selection_required");
    const acted = await send(phone, tap ? preview.id(title) : title, { tap });
    assert.doesNotMatch(acted.text, HELD);
    const { buyerDiscovery } = acted.session.metadata as { buyerDiscovery?: { recommendations?: unknown[] } };
    assert.deepEqual([acted.session.state, buyerDiscovery?.recommendations?.length], ["buyer_selection_required", 1]);
    assert.equal((await drafts(phone)).length, saved);
    if (!saved) assert.match((await send(phone, preview.id("Save private draft"), { tap: true })).text, OUT_OF_DATE);
  }
});

test("an unfinished return still holds the sale buttons while Neo asks which product is meant", async () => {
  await (shoes ??= createShoes());
  const phone = person();
  const preview = await send(phone, SALE);
  await send(phone, "Black loafer size 42", { plan: { ...SEARCH, extractedEntities: { productQuery: "black loafer" } } });
  const asked = await send(phone, "How much is it?", { plan: { ...SEARCH, extractedEntities: {} } });
  assert.equal(asked.session.state, "buyer_selection_required");
  const metadata = { ...asked.session.metadata as object, buyerReturn: { step: "claim", orderId: "order", orderNumber: "NEO-1", type: "return_request" } };
  await db.execute("UPDATE chat_sessions SET metadata_json = $1 WHERE id = $2", [JSON.stringify(metadata), asked.session.id]);
  assert.match((await send(phone, preview.id("Save private draft"), { tap: true })).text, HELD);
  assert.deepEqual(await drafts(phone), []);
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
