import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder } from "../src/commerce/orders";
import type { ChatIntent, ChatRoleContext } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { ProviderResponseError, replayOutboxCommand, runDurableWorkerOnce, TransientProviderError } from "../src/shared/durable-queue";
import { initiatePayment, mockPaymentProvider } from "../src/shared/payments";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { openSupportCase } from "../src/shared/support";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { getChatSession, ingestWhatsAppWebhook, mockConversationPlanner, processWhatsAppPaymentWebhook, sendWhatsAppMessage } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { bindChoices, typedLabel } from "../../../whatsapp/neo-commerce/src/commerce-bound-choices";

/**
 * #624: Commerce rows and buttons whose id names no record (a position, a bare verb) are sent with engine control
 * ids bound to the conversation, the records on screen and an expiry. A tap from anywhere else changes nothing.
 */

type Choice = { id: string; title: string };
type Result = Awaited<ReturnType<typeof ingestWhatsAppWebhook>>;

const BUYER = "+2348070000001";
const OTHER_BUYER = "+2348070000002";
const SELLER = "+2348040000000";
const CONTROL_ID = /^cpick-[0-9a-f]{32}\.\d+\.[0-9a-f]{12}$/;

function choices(result: Result): Choice[] {
  const interactive = (result.outboundMessage?.rawPayload as { interactive?: { buttons?: Choice[]; sections?: Array<{ rows: Choice[] }> } } | undefined)?.interactive;
  return interactive?.buttons ?? interactive?.sections?.flatMap((section) => section.rows) ?? [];
}

function choice(result: Result, title: string): Choice {
  const found = choices(result).find((item) => item.title === title);
  assert.ok(found, `no choice ${title} in ${JSON.stringify(choices(result))}: ${result.outboundMessage?.body}`);
  return found;
}

async function ingest(
  db: AppDatabase,
  body: string,
  from: string,
  options: { tap?: boolean; eventId?: string; intent?: ChatIntent; roleContext?: ChatRoleContext } = {},
): Promise<Result> {
  const eventId = options.eventId ?? randomUUID();
  const rawBody = JSON.stringify({ eventId, providerMessageId: `${eventId}-message`, fromPhoneNumber: from, messageType: options.tap ? "interactive" : "text", body });
  const { intent, roleContext } = options;
  return ingestWhatsAppWebhook(db, {
    rawBody,
    signature: createMockWhatsAppSignature(rawBody),
    ...(intent ? { conversationPlanner: { name: "test-llm", plan: () => ({ intent, roleContext: roleContext ?? "unknown", confidence: 1, replyMode: "text" as const, action: "none" as const, selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test plan" }) } } : {}),
  });
}

const tap = (db: AppDatabase, id: string, from: string, eventId?: string) => ingest(db, id, from, { tap: true, eventId });

async function snapshot(db: AppDatabase, sessionId: string): Promise<unknown> {
  const session = await getChatSession(db, sessionId);
  return { state: session.state, stateVersion: session.stateVersion, metadata: session.metadata };
}

async function assertOutOfDate(db: AppDatabase, sessionId: string, act: () => Promise<Result>): Promise<void> {
  const before = await snapshot(db, sessionId);
  const orders = await db.query("SELECT id, status FROM orders ORDER BY id");
  const result = await act();
  assert.match(result.outboundMessage?.body ?? "", /out of date, so I did not change anything/);
  assert.deepEqual(await snapshot(db, sessionId), before);
  assert.deepEqual(await db.query("SELECT id, status FROM orders ORDER BY id"), orders);
}

/** A shop with a private pickup point, two serums and, when asked, one paid order for each. */
async function seed(db: AppDatabase, options: { paidOrders?: boolean } = {}): Promise<{ orderIds: string[] }> {
  const owner = await createUser(db, { phoneNumber: SELLER, roles: ["merchant_owner"] });
  const pickup = await createAddress(db, { userId: owner.id, recipientName: "Bound Store", phoneNumber: SELLER, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Bound Store", category: "beauty", whatsappNumber: SELLER, pickupAddressId: pickup.id, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Bound Store", slug: "bound-store", status: "active" });
  const variantIds: string[] = [];
  for (const [title, price] of [["Glow Serum", 8_500_00], ["Night Serum", 9_500_00]] as const) {
    const product = await createProduct(db, { storeId: store.id, title, category: "beauty", basePrice: price });
    const variant = await createProductVariant(db, { productId: product.id, sku: `SKU-${product.id}`, name: "Default", price, initialStock: 5 });
    await publishProduct(db, product.id);
    variantIds.push(variant.id);
  }
  const orderIds: string[] = [];
  if (options.paidOrders) {
    const buyer = await createUser(db, { phoneNumber: "+2348070000009", roles: ["buyer"] });
    const address = await createAddress(db, { userId: buyer.id, recipientName: "Ada Buyer", phoneNumber: buyer.phoneNumber, line1: "1 Test Street", city: "Ikeja", state: "Lagos" });
    for (const productVariantId of variantIds) {
      const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId, quantity: 1, deliveryAddressId: address.id, actor: { actorType: "user", actorId: buyer.id } });
      const payment = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
      await processWhatsAppPaymentWebhook(db, { payload: { eventId: `paid-${order.id}`, providerReference: payment.providerReference, status: "confirmed", payerName: "Ada Buyer", confirmedAt: new Date().toISOString() } });
      orderIds.push(order.id);
    }
  }
  return { orderIds };
}

async function withDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
  }
}

const search = (db: AppDatabase, from = BUYER) => ingest(db, "show me serum", from, { intent: "buyer_discovery", roleContext: "buyer" });
const discovery = async (db: AppDatabase, sessionId: string) =>
  (await getChatSession(db, sessionId)).metadata as { buyerDiscovery?: { selectedVariantId?: string; recommendations?: Array<{ variantId: string }> } };
const selectedVariant = async (db: AppDatabase, sessionId: string) => (await discovery(db, sessionId)).buyerDiscovery?.selectedVariantId;
const recommended = async (db: AppDatabase, sessionId: string) => (await discovery(db, sessionId)).buyerDiscovery?.recommendations ?? [];

test("recommendation rows are bound control ids; a tap picks the record that was shown, once", async () => {
  await withDb(async (db) => {
    await seed(db);
    const listed = await search(db);
    const rows = choices(listed);
    assert.equal(rows.length, 2, listed.outboundMessage?.body ?? "");
    assert.ok(rows.every((row) => CONTROL_ID.test(row.id)), JSON.stringify(rows));

    // A later notice that sends no choices and leaves the records alone does not retire a tap.
    const shown = await recommended(db, listed.session.id);
    await sendWhatsAppMessage(db, { toPhoneNumber: BUYER, messageType: "text", body: "Your delivery update is on the way." });
    const picked = await tap(db, rows[1]!.id, BUYER, "tap-second");
    assert.equal(await selectedVariant(db, listed.session.id), shown[1]!.variantId);
    assert.equal(picked.message.body, "2", "history keeps the row's own reply, not the control id");

    const again = await tap(db, rows[1]!.id, BUYER, "tap-second");
    assert.equal(again.duplicate, true);
  });
});

test("a typed number still picks a recommendation", async () => {
  await withDb(async (db) => {
    await seed(db);
    const listed = await search(db);
    const shown = await recommended(db, listed.session.id);
    await ingest(db, "2", BUYER);
    assert.equal(await selectedVariant(db, listed.session.id), shown[1]!.variantId);
  });
});

test("a tap from another chat, after the list changed, or after expiry changes nothing", async () => {
  await withDb(async (db) => {
    await seed(db);
    const listed = await search(db);
    const row = choices(listed)[0]!;

    // A newer list supersedes the old one even when the records did not change.
    await search(db);
    await assertOutOfDate(db, listed.session.id, () => tap(db, row.id, BUYER));

    const other = await search(db, OTHER_BUYER);
    await assertOutOfDate(db, other.session.id, () => tap(db, row.id, OTHER_BUYER));

    await ingest(db, "show me categories", BUYER);
    await assertOutOfDate(db, listed.session.id, () => tap(db, row.id, BUYER));

    const fresh = await search(db);
    const session = await getChatSession(db, fresh.session.id);
    const metadata = session.metadata as { presentation: { choiceOffer: { expiresAt: string } } };
    metadata.presentation.choiceOffer.expiresAt = new Date(Date.now() - 1_000).toISOString();
    await db.execute("UPDATE chat_sessions SET metadata_json = $1 WHERE id = $2", [JSON.stringify(metadata), session.id]);
    await assertOutOfDate(db, session.id, () => tap(db, choices(fresh)[0]!.id, BUYER));
  });
});

const sellerList = (db: AppDatabase) => ingest(db, "View orders", SELLER, { intent: "seller_orders", roleContext: "seller" });
const statuses = async (db: AppDatabase, orderIds: string[]) => Promise.all(orderIds.map(async (id) => (await getOrder(db, id)).status));
const selectedOrder = async (db: AppDatabase, sessionId: string) =>
  ((await getChatSession(db, sessionId)).metadata as { sellerOrders?: { selectedOrderId?: string } }).sellerOrders?.selectedOrderId;

test("a button from one order's card never acts on the order opened after it", async () => {
  await withDb(async (db) => {
    const { orderIds } = await seed(db, { paidOrders: true });
    const list = await sellerList(db);
    const rows = choices(list);
    assert.ok(rows.length === 2 && rows.every((row) => CONTROL_ID.test(row.id)), JSON.stringify(rows));

    const first = await tap(db, rows[0]!.id, SELLER);
    const firstAccept = choice(first, "Accept order");
    assert.match(firstAccept.id, CONTROL_ID);
    const firstOrder = await selectedOrder(db, list.session.id);

    const secondList = await sellerList(db);
    await assertOutOfDate(db, list.session.id, () => tap(db, firstAccept.id, SELLER));
    const second = await tap(db, choices(secondList)[1]!.id, SELLER);
    assert.notEqual(await selectedOrder(db, list.session.id), firstOrder);
    await assertOutOfDate(db, list.session.id, () => tap(db, firstAccept.id, SELLER));

    // The current card's button still opens the existing acceptance review; nothing is accepted yet.
    const review = await tap(db, choice(second, "Accept order").id, SELLER);
    assert.match(review.outboundMessage?.body ?? "", /Accept .+ and start preparing it\?/);
    assert.deepEqual(await statuses(db, orderIds), ["paid", "paid"]);

    const accepted = await tap(db, choice(review, "Confirm acceptance").id, SELLER);
    assert.match(choice(accepted, "Mark preparing").id, CONTROL_ID);
    // A position is never enough for a button that changes the order.
    await ingest(db, "1", SELLER);
    assert.equal((await statuses(db, orderIds)).filter((status) => status === "preparing").length, 0);
  });
});

test("the exact label of a shown button works typed, and history keeps what was typed", async () => {
  await withDb(async (db) => {
    await seed(db, { paidOrders: true });
    const list = await ingest(db, "View customers", SELLER, { intent: "seller_customers", roleContext: "seller" });
    const detail = await tap(db, choices(list)[0]!.id, SELLER);
    assert.match(choice(detail, "Thank-you note").id, CONTROL_ID);

    const preview = await ingest(db, "thank-you note", SELLER);
    assert.equal(preview.session.state, "seller_customer_follow_up_confirmation", preview.outboundMessage?.body ?? "");
    assert.equal(preview.message.body, "thank-you note");
    choice(preview, "Confirm send");
  });
});

test("two chats handled at the same time each get their own bound rows", async () => {
  await withDb(async (db) => {
    await seed(db);
    const [mine, theirs] = await Promise.all([search(db), search(db, OTHER_BUYER)]);
    for (const listed of [mine, theirs]) {
      const rows = choices(listed);
      assert.ok(rows.length === 2 && rows.every((row) => CONTROL_ID.test(row.id)), JSON.stringify(rows));
    }
    const shown = await recommended(db, mine.session.id);
    await tap(db, choices(mine)[1]!.id, BUYER);
    assert.equal(await selectedVariant(db, mine.session.id), shown[1]!.variantId);
  });
});

/** Moves a session's bound offers, and optionally its last activity, into the past. */
async function age(db: AppDatabase, sessionId: string, milliseconds: number, options: { idle?: boolean } = {}): Promise<void> {
  const session = await getChatSession(db, sessionId);
  const metadata = session.metadata as { presentation: Record<string, { expiresAt?: string } | undefined> };
  for (const offer of [metadata.presentation.choiceOffer, metadata.presentation.heldChoiceOffer]) {
    if (offer?.expiresAt) (offer as { expiresAt: string }).expiresAt = new Date(Date.parse(offer.expiresAt) - milliseconds).toISOString();
  }
  await db.execute("UPDATE chat_sessions SET metadata_json = $1 WHERE id = $2", [JSON.stringify(metadata), sessionId]);
  if (options.idle) await db.execute("UPDATE chat_sessions SET last_message_at = $1 WHERE id = $2", [new Date(Date.parse(session.lastMessageAt) - milliseconds).toISOString(), sessionId]);
}

const MINUTE = 60_000;

/** A seller whose open order card offers "Mark preparing". */
async function cardToPrepare(db: AppDatabase): Promise<{ sessionId: string; orderId: string; button: Choice; card: Result }> {
  const { orderIds } = await seed(db, { paidOrders: true });
  const list = await sellerList(db);
  const opened = await tap(db, choices(list)[0]!.id, SELLER);
  const review = await tap(db, choice(opened, "Accept order").id, SELLER);
  const card = await tap(db, choice(review, "Confirm acceptance").id, SELLER);
  const selected = await selectedOrder(db, list.session.id);
  assert.ok(selected && orderIds.includes(selected));
  return { sessionId: list.session.id, orderId: selected, button: choice(card, "Mark preparing"), card };
}

const bodyOf = (result: Result) => result.outboundMessage?.body ?? "";
const orderStatuses = (db: AppDatabase) => db.query("SELECT id, status FROM orders ORDER BY id");

test("an open confirmation takes only its own choices, and a wrong shop guess reads nothing behind it", async () => {
  await withDb(async (db) => {
    const { orderIds } = await seed(db, { paidOrders: true });
    const shopTask = async (sessionId: string) => {
      const { sellerOrders, sellerCustomers } = (await getChatSession(db, sessionId)).metadata as { sellerOrders?: { dispatchConfirmation?: unknown }; sellerCustomers?: unknown };
      return { sellerOrders, sellerCustomers };
    };
    /** An unrelated message planned as this shop task gets an ordinary answer, and the confirmation waits unchanged. */
    const unrelated = async (sessionId: string, intent: ChatIntent) => {
      const before = await shopTask(sessionId);
      const reply = await ingest(db, "Can you suggest a birthday venue?", SELLER, { intent, roleContext: "seller" });
      assert.ok(bodyOf(reply));
      assert.doesNotMatch(bodyOf(reply), /order|serum|naira|₦|handoff|courier|recipient|customer|Ada/i);
      assert.deepEqual(await shopTask(sessionId), before);
    };
    const label = (body: string, intent: ChatIntent) => ingest(db, body, SELLER, { intent, roleContext: "seller" });

    const list = await sellerList(db);
    const sessionId = list.session.id;
    const review = await tap(db, choice(await tap(db, choices(list)[0]!.id, SELLER), "Accept order").id, SELLER);
    await unrelated(sessionId, "seller_orders");
    // The typed label is this confirmation's answer. Typing it still accepts nothing, and the button still works.
    assert.match(bodyOf(await label("Confirm acceptance", "seller_orders")), /Accept .+ and start preparing it\?/);
    assert.deepEqual(await statuses(db, orderIds), ["paid", "paid"]);
    const orderId = (await selectedOrder(db, sessionId))!;
    let card = await tap(db, choice(review, "Confirm acceptance").id, SELLER);
    assert.equal((await getOrder(db, orderId)).status, "accepted");

    card = await tap(db, choice(card, "Mark preparing").id, SELLER);
    card = await tap(db, choice(card, "Mark ready").id, SELLER);
    card = await tap(db, choice(card, "Request dispatch").id, SELLER);
    const dispatch = await tap(db, choice(card, "Confirm dispatch").id, SELLER);
    assert.match(bodyOf(dispatch), /until you confirm this exact current quote/);
    assert.ok((await shopTask(sessionId)).sellerOrders?.dispatchConfirmation);
    const status = (await getOrder(db, orderId)).status;
    await unrelated(sessionId, "seller_orders");
    assert.match(bodyOf(await label("Confirm dispatch", "seller_orders")), /Nothing was dispatched/);
    assert.equal((await getOrder(db, orderId)).status, status);

    await ingest(db, "Show my customers", SELLER);
    await ingest(db, "1", SELLER);
    const preview = await ingest(db, "thank_you", SELLER);
    choice(preview, "Confirm send");
    await unrelated(sessionId, "seller_customers");
    assert.match(bodyOf(await label("Confirm send", "seller_customers")), /Review the recipient and message/);
  });
});

test("a sold order number planned as shopping opens that order for its shop only", async () => {
  await withDb(async (db) => {
    const { orderIds } = await seed(db, { paidOrders: true });
    const order = await getOrder(db, orderIds[0]!);
    const ask = (from: string) => ingest(db, `Can you find ${order.orderNumber} for me?`, from, { intent: "buyer_discovery", roleContext: "buyer" });
    const shop = await ask(SELLER);
    assert.equal(shop.session.currentIntent, "seller_orders");
    assert.match(bodyOf(shop), /Glow Serum/);
    assert.match(bodyOf(shop), /Accept order/);
    const stranger = await ask(OTHER_BUYER);
    assert.match(bodyOf(stranger), /order/i);
    assert.doesNotMatch(bodyOf(stranger), /Glow Serum|Bound Store|Ada|paid/i);
    assert.deepEqual(await statuses(db, orderIds), ["paid", "paid"]);
  });
});

test("a second tap on a completed action sends the current state again and does not act again", async () => {
  await withDb(async (db) => {
    const { sessionId, orderId, button } = await cardToPrepare(db);
    const done = await tap(db, button.id, SELLER, "prepare-once");
    assert.equal((await getOrder(db, orderId)).status, "preparing");
    const before = await snapshot(db, sessionId);
    const orders = await orderStatuses(db);

    const again = await tap(db, button.id, SELLER, "prepare-twice");
    assert.equal(bodyOf(again), bodyOf(done));
    assert.doesNotMatch(bodyOf(again), /out of date/);
    assert.equal(again.message.body, "Mark preparing");
    assert.deepEqual(await orderStatuses(db), orders);
    assert.deepEqual((await snapshot(db, sessionId) as { metadata: { sellerOrders: unknown } }).metadata.sellerOrders, (before as { metadata: { sellerOrders: unknown } }).metadata.sellerOrders);
    // The card that came back still works.
    await tap(db, choice(again, "Mark ready").id, SELLER);
    assert.equal((await getOrder(db, orderId)).status, "ready_for_dispatch");
  });
});

test("a second tap on Cancel this task repeats the cancellation reply", async () => {
  await withDb(async (db) => {
    await seed(db);
    await search(db);
    const greeted = await ingest(db, "hello", BUYER);
    const cancel = choice(greeted, "Cancel this task");
    const cancelled = await tap(db, cancel.id, BUYER, "cancel-once");
    const again = await tap(db, cancel.id, BUYER, "cancel-twice");
    assert.equal(bodyOf(again), bodyOf(cancelled));
    assert.equal(again.session.state, cancelled.session.state);
  });
});

test("under outbox delivery a second tap does not supersede the reply that is still queued", async () => {
  await withDb(async (db) => {
    const { sessionId, orderId, button } = await cardToPrepare(db);
    const { delivered, receive, drain, hold } = outboxPipeline(db, button.id);
    await receive("outbox-prepare-once");
    assert.equal((await getOrder(db, orderId)).status, "preparing");
    await receive("outbox-prepare-twice");
    hold(false);
    await drain();
    assert.equal(delivered.filter((body) => /is now being prepared/.test(body)).length, 1, JSON.stringify(delivered));
    assert.equal(delivered.some((body) => /out of date/.test(body)), false, JSON.stringify(delivered));

    // Once that reply has gone out, another tap gets the current state again.
    await receive("outbox-prepare-thrice");
    await drain();
    assert.equal(delivered.filter((body) => /is now being prepared/.test(body)).length, 2, JSON.stringify(delivered));
    assert.equal((await getOrder(db, orderId)).status, "preparing");
    assert.ok(sessionId);
  });
});

test("under outbox delivery a second Confirm publish leaves the first answer to arrive", async () => {
  await withDb(async (db) => {
    await seed(db);
    await ingest(db, "Add product: Rose Serum, ₦7,000, 4 available", SELLER, { intent: "product_creation", roleContext: "seller" });
    const confirm = choice(await ingest(db, "publish", SELLER), "Confirm publish").id;
    const { delivered, receive, drain, hold } = outboxPipeline(db, confirm);
    await receive("outbox-publish-once");
    await receive("outbox-publish-twice");
    hold(false);
    await drain();
    assert.equal(delivered.filter((body) => /is now published/.test(body)).length, 1, JSON.stringify(delivered));
    assert.equal(delivered.length, 1, JSON.stringify(delivered));

    // Once that answer has gone out, another tap is told what is true now.
    await receive("outbox-publish-thrice");
    await drain();
    assert.match(delivered[1] ?? "", /is already published/);
    assert.equal((await db.query("SELECT id FROM products WHERE title = 'Rose Serum'")).length, 1);
  });
});

test("an old Confirm publish leaves the newer draft reply queued for delivery", async () => {
  await withDb(async (db) => {
    await seed(db);
    await ingest(db, "Add product: Rose Serum, ₦7,000, 4 available", SELLER, { intent: "product_creation", roleContext: "seller" });
    const confirm = choice(await ingest(db, "publish", SELLER), "Confirm publish").id;
    const { delivered, receive, drain, hold } = outboxPipeline(db, confirm);
    hold(false);
    await receive("publish-serum");
    await drain();
    assert.match(delivered[0] ?? "", /is now published/);

    hold(true);
    await receive("start-scarf", "Add product: Red scarf, ₦7,000, 4 available");
    await receive("repeat-serum");
    hold(false);
    await drain();
    assert.match(delivered[1] ?? "", /Red Scarf/i, JSON.stringify(delivered));
    assert.equal(delivered.length, 2);

    await receive("repeat-serum-after-delivery");
    await drain();
    assert.match(delivered[2] ?? "", /Rose Serum is already published/);
  });
});

test("a stale publication card leaves the newer draft reply queued for delivery", async () => {
  await withDb(async (db) => {
    await seed(db);
    await ingest(db, "Add product: Rose Serum, ₦7,000, 4 available", SELLER, { intent: "product_creation", roleContext: "seller" });
    const confirm = choice(await ingest(db, "publish", SELLER), "Confirm publish").id;
    await tap(db, confirm, SELLER);
    await ingest(db, "Add product: Blue tote, ₦8,000, 2 available", SELLER, { intent: "product_creation", roleContext: "seller" });
    const newer = choice(await ingest(db, "publish", SELLER), "Confirm publish").id;
    assert.match((await tap(db, newer, SELLER)).outboundMessage?.body ?? "", /is now published/);
    const { delivered, receive, drain, hold } = outboxPipeline(db, confirm);
    await receive("start-scarf", "Add product: Red scarf");
    await receive("repeat-serum");
    hold(false);
    await drain();
    assert.match(delivered[0] ?? "", /still need the price and stock quantity/i, JSON.stringify(delivered));
    assert.equal(delivered.length, 1);

    await receive("repeat-serum-after-delivery");
    await drain();
    assert.match(delivered[1] ?? "", /out of date/);
  });
});

test("an order card's button still works after 30 minutes, in an active chat and after a quiet one", async () => {
  for (const idle of [false, true]) {
    await withDb(async (db) => {
      const { sessionId, orderId, button } = await cardToPrepare(db);
      await age(db, sessionId, 31 * MINUTE, { idle });
      await tap(db, button.id, SELLER);
      assert.equal((await getOrder(db, orderId)).status, "preparing", `idle=${idle}`);
    });
  }
});

test("an order card tapped after a day gets a fresh card and changes nothing on the order", async () => {
  await withDb(async (db) => {
    const { sessionId, orderId, button } = await cardToPrepare(db);
    await age(db, sessionId, 25 * 60 * MINUTE, { idle: true });
    const status = (await getOrder(db, orderId)).status;
    const fresh = await tap(db, button.id, SELLER);
    assert.equal((await getOrder(db, orderId)).status, status);
    assert.match(bodyOf(fresh), /had expired/);
    assert.match(bodyOf(fresh), /Serum · NGN[\s\S]*Status: Accepted/);
    assert.equal(bodyOf(await tap(db, button.id, SELLER)), bodyOf(fresh));
    await tap(db, choice(fresh, "Mark preparing").id, SELLER);
    assert.equal((await getOrder(db, orderId)).status, "preparing");
  });
});

test("a greeting keeps the list or card before it usable, with its own checks and expiry", async () => {
  await withDb(async (db) => {
    await seed(db);
    const listed = await search(db);
    const shown = await recommended(db, listed.session.id);
    await ingest(db, "hello", BUYER);
    const greeted = await ingest(db, "good morning", BUYER);
    choice(greeted, "Continue");
    await tap(db, choices(listed)[1]!.id, BUYER);
    assert.equal(await selectedVariant(db, listed.session.id), shown[1]!.variantId);
  });
  await withDb(async (db) => {
    const { sessionId, orderId, button } = await cardToPrepare(db);
    const greeted = await ingest(db, "hello", SELLER);
    choice(greeted, "Continue");
    await tap(db, button.id, SELLER);
    assert.equal((await getOrder(db, orderId)).status, "preparing", sessionId);
  });
  await withDb(async (db) => {
    await seed(db);
    const listed = await search(db);
    await ingest(db, "hello", BUYER);
    await age(db, listed.session.id, 31 * MINUTE);
    await assertOutOfDate(db, listed.session.id, () => tap(db, choices(listed)[0]!.id, BUYER));
  });
});

test("a tap while support holds the chat is stored as the label that was tapped", async () => {
  await withDb(async (db) => {
    const { sessionId, orderId, button } = await cardToPrepare(db);
    await db.execute("UPDATE chat_sessions SET automation_status = 'paused' WHERE id = $1", [sessionId]);
    const held = await tap(db, button.id, SELLER);
    assert.equal(held.message.body, "Mark preparing");
    assert.notEqual((await getOrder(db, orderId)).status, "preparing");
  });
});

test("rows that shorten to the same title are still bound, and a list too long to bind is left alone", () => {
  const list = (rows: Array<{ id: string; title: string }>) => ({ messageType: "interactive" as const, body: "Pick", interactive: { type: "list" as const, body: "Pick", buttonText: "Choose", sections: [{ rows }] } });
  const input = { sessionId: "chat", seed: "seed", now: new Date().toISOString(), ttlMs: MINUTE };
  for (const rows of [
    [{ id: "continue_shop:store_first", title: "Continue: Adaeze Bea…" }, { id: "continue_shop:store_second", title: "Continue: Adaeze Bea…" }],
    [{ id: "continue_shop:store_first", title: "Continue with Adaeze x" }, { id: "continue_shop:store_second", title: "Continue with Bolanle" }],
  ]) {
    const bound = bindChoices(list(rows), input);
    assert.ok(bound, JSON.stringify(rows));
    const ids = bound.content.interactive!.type === "list" ? bound.content.interactive!.sections[0]!.rows.map((row) => row.id) : [];
    assert.ok(ids.length === 2 && ids.every((id) => CONTROL_ID.test(id)) && ids[0] !== ids[1], JSON.stringify(ids));
    assert.equal(bound.offer.controls.length, 2);
    const labels = bound.offer.interaction.choices.map((item) => item.label);
    assert.equal(new Set(labels).size, 2);
    assert.equal(labels.includes("Continue: Adaeze Bea…"), false, "a title two rows share picks neither when typed");
  }
  assert.equal(bindChoices(list(Array.from({ length: 11 }, (_, index) => ({ id: String(index + 1), title: `Row ${index + 1}` }))), input), undefined);
});

test("stored tap replies and offers reach neither the planner nor a support case", async () => {
  await withDb(async (db) => {
    const { button } = await cardToPrepare(db);
    await tap(db, button.id, SELLER);
    let planned = "";
    const rawBody = JSON.stringify({ eventId: "planner-turn", providerMessageId: "planner-turn-message", fromPhoneNumber: SELLER, messageType: "text", body: "what should I do with it" });
    await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: { name: "test-llm", plan: (input) => { planned = JSON.stringify(input.session); return { intent: "unknown", roleContext: "seller", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test plan" }; } },
    });
    assert.ok(planned.includes("sellerOrders"), planned);
    assert.doesNotMatch(planned, /lastChoiceTap|choiceOffer|cpick-/);
  });
  await withDb(async (db) => {
    const { button } = await cardToPrepare(db);
    await tap(db, button.id, SELLER);
    const sellerSession = await db.queryOne<{ id: string; user_id: string }>("SELECT id, user_id FROM chat_sessions WHERE phone_number = $1", [SELLER]);
    await openSupportCase(db, { chatSessionId: sellerSession!.id, requesterUserId: sellerSession!.user_id, reason: "Needs a person" });
    const cases = await db.query<{ resume_state_json: string }>("SELECT resume_state_json FROM support_cases");
    assert.equal(cases.length, 1);
    assert.doesNotMatch(cases[0]!.resume_state_json, /lastChoiceTap|choiceOffer|cpick-/);
  });
});

/** The worker pipeline in outbox mode, with a provider that can be made to fail so replies stay queued. */
function outboxPipeline(db: AppDatabase, controlId: string) {
  const delivered: string[] = [];
  let holding = true;
  let sequence = 100;
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage(message) {
      if (holding) throw new TransientProviderError("temporary outage");
      delivered.push(message.body ?? message.interactive?.body ?? "");
      return { providerMessageId: `delivered-${delivered.length}`, rawPayload: { accepted: true } };
    },
  };
  const handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true });
  return {
    delivered,
    hold: (value: boolean) => { holding = value; },
    receive: async (eventId: string, text?: string) => {
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: SELLER, messageType: text ? "text" : "interactive", body: text ?? controlId, occurredAt: new Date().toISOString(), providerSequence: String(sequence++) });
      await receiveWhatsAppCallback(db, { provider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
      await runDurableWorkerOnce(db, handlers);
    },
    drain: async () => {
      await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE status = 'retry'", ["2000-01-01T00:00:00.000Z"]);
      for (let index = 0; index < 8; index += 1) await runDurableWorkerOnce(db, handlers);
    },
  };
}

test("a reply that was dead-lettered is sent again, not waited for", async () => {
  await withDb(async (db) => {
    const { orderId, button } = await cardToPrepare(db);
    const { delivered, receive, drain, hold } = outboxPipeline(db, button.id);
    await receive("dead-prepare-once");
    await db.execute("UPDATE outbox_commands SET status = 'dead_letter' WHERE status IN ('pending', 'retry')");
    hold(false);
    await receive("dead-prepare-twice");
    await drain();
    assert.equal(delivered.filter((body) => /is now being prepared/.test(body)).length, 1, JSON.stringify(delivered));
    assert.equal((await getOrder(db, orderId)).status, "preparing");
  });
});

const notice = (db: AppDatabase, to: string) => sendWhatsAppMessage(db, { toPhoneNumber: to, messageType: "text", body: "An update about your order." });
const cancelElsewhere = (db: AppDatabase, orderId: string) => db.execute("UPDATE orders SET status = 'cancelled' WHERE id = $1", [orderId]);

test("a second tap never resends an order card that may be out of date", async () => {
  for (const { notified, cancelled } of [{ notified: true, cancelled: true }, { notified: true, cancelled: false }, { notified: false, cancelled: true }]) {
    await withDb(async (db) => {
      await seed(db, { paidOrders: true });
      const list = await sellerList(db);
      const row = choices(list)[0]!;
      const card = await tap(db, row.id, SELLER);
      assert.match(bodyOf(card), /Status: Paid/);
      const orderId = (await selectedOrder(db, list.session.id))!;
      if (cancelled) await cancelElsewhere(db, orderId);
      if (notified) await notice(db, SELLER);

      const label = `notified=${notified} cancelled=${cancelled}`;
      const again = await tap(db, row.id, SELLER);
      assert.match(bodyOf(again), /here is the order as it is now/, label);
      assert.match(bodyOf(again), cancelled ? /Status: Cancelled/ : /Status: Paid/, label);
      assert.equal((await getOrder(db, orderId)).status, cancelled ? "cancelled" : "paid", label);
      // And a third tap repeats that fresh card.
      assert.equal(bodyOf(await tap(db, row.id, SELLER)), bodyOf(again), label);
    });
  }
});

test("a second tap after a notice is out of date when there is no order to show", async () => {
  await withDb(async (db) => {
    await seed(db);
    await search(db);
    const cancel = choice(await ingest(db, "hello", BUYER), "Cancel this task");
    const cancelled = await tap(db, cancel.id, BUYER);
    await notice(db, BUYER);
    const again = await tap(db, cancel.id, BUYER);
    assert.match(bodyOf(again), /out of date/);
    assert.equal(again.session.state, cancelled.session.state);
  });
});

test("the seller's stored tap state never holds a buyer's phone number", async () => {
  await withDb(async (db) => {
    const { sessionId, button } = await cardToPrepare(db);
    const done = await tap(db, button.id, SELLER);
    assert.match(bodyOf(done), /\+2348070000009/, "the reply itself names the buyer");
    const stored = await db.queryOne<{ metadata_json: string }>("SELECT metadata_json FROM chat_sessions WHERE id = $1", [sessionId]);
    assert.match(stored!.metadata_json, /lastChoiceTap/);
    assert.doesNotMatch(stored!.metadata_json, /2348070000009/);
  });
});

test("a second tap shows the order as it is now when only a line on its card changed", async () => {
  for (const { change, shown } of [
    { change: "shipment", shown: /Shipment: NEO-TRACK-9\./ },
    { change: "payment", shown: /Payment: Refunded\./ },
  ]) {
    await withDb(async (db) => {
      const { orderId, button } = await cardToPrepare(db);
      const done = await tap(db, button.id, SELLER);
      assert.doesNotMatch(bodyOf(done), shown);
      const status = (await getOrder(db, orderId)).status;
      if (change === "shipment") {
        await db.execute(
          `INSERT INTO shipments (id, order_id, provider, status, pickup_address_id, delivery_address_id, tracking_number, tracking_url, quoted_fee, promised_delivery_window, provider_reference, provider_payload, created_at, updated_at)
           SELECT $1, orders.id, 'mock', 'pending', merchants.pickup_address_id, orders.delivery_address_id, 'NEO-TRACK-9', NULL, 250000, '2-4 business days', 'mock-shipment-9', '{}', $2, $2
           FROM orders JOIN merchants ON merchants.id = orders.merchant_id WHERE orders.id = $3`,
          [randomUUID(), new Date().toISOString(), orderId],
        );
      } else {
        await db.execute("UPDATE payments SET status = 'refunded' WHERE order_id = $1", [orderId]);
      }

      const again = await tap(db, button.id, SELLER);
      assert.equal((await getOrder(db, orderId)).status, status, change);
      assert.match(bodyOf(again), /here is the order as it is now/, change);
      assert.match(bodyOf(again), shown, change);
      assert.equal(bodyOf(await tap(db, button.id, SELLER)), bodyOf(again), change);
    });
  }
});

/** Worker pipeline whose provider refuses every button and list, as Meta does for a shape it will not take. */
function rejectingPipeline(db: AppDatabase) {
  const delivered: string[] = [];
  let rejected = 0;
  let sequence = 500;
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage(message) {
      if (message.interactive) {
        rejected += 1;
        throw new ProviderResponseError("Unsupported message.", { error: { code: 131009 } }, 400);
      }
      delivered.push(message.body ?? "");
      return { providerMessageId: `text-${delivered.length}`, rawPayload: { accepted: true } };
    },
  };
  const handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: { ...mockConversationPlanner, plan: async (input) => {
    const plan = await mockConversationPlanner.plan(input);
    return input.body === "View customers" ? { ...plan, intent: "seller_customers", roleContext: "seller" } : plan;
  } }, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true });
  const pass = () => runDurableWorkerOnce(db, handlers);
  const receive = async (text: string) => {
    const eventId = randomUUID();
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: SELLER, messageType: "text", body: text, occurredAt: new Date().toISOString(), providerSequence: String(sequence++) });
    await receiveWhatsAppCallback(db, { provider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
    await pass();
  };
  return {
    delivered, pass, receive, rejected: () => rejected,
    say: async (text: string) => { await receive(text); for (let index = 0; index < 4; index += 1) await pass(); return delivered.at(-1) ?? ""; },
  };
}

test("after a list or card is rejected, the listed words still choose and act", async () => {
  await withDb(async (db) => {
    const { orderIds } = await seed(db, { paidOrders: true });
    const { say, rejected } = rejectingPipeline(db);
    const list = await say("View orders");
    assert.match(list, /I couldn't show tap options here/);
    assert.match(list, /\(reply 1\)/);
    assert.match(await say("1"), /- Accept order/);
    const review = await say("Accept order");
    // The confirmation is bound to its button, so words alone cannot give it and it is not offered as words.
    assert.match(review, /- Update handoff\n\nTo choose, reply as shown\. Some actions need a tap and are not listed\./);
    assert.doesNotMatch(review, /- Confirm acceptance|- Not now/);
    await say("Confirm acceptance");
    assert.deepEqual(await statuses(db, orderIds), ["paid", "paid"]);
    assert.ok(rejected() >= 3);
  });
});

test("after a rejected list, a listed title typed back resolves the choice that was shown", async () => {
  await withDb(async (db) => {
    await seed(db, { paidOrders: true });
    const { say } = rejectingPipeline(db);
    assert.match(await say("View customers"), /I couldn't show tap options here[\s\S]*\(reply 1\)/);
    assert.match(await say("1"), /- Thank-you note/);
    // "Thank-you note" is the title of the control "thank_you": only the offer that was shown can read it.
    await say("thank-you note");
    const session = await db.queryOne<{ state: string }>("SELECT state FROM chat_sessions WHERE phone_number = $1", [SELLER]);
    assert.equal(session?.state, "seller_customer_follow_up_confirmation");
  });
});

test("a newer message supersedes a text copy still waiting, and a replay does not resend the rejected reply", async () => {
  await withDb(async (db) => {
    await seed(db, { paidOrders: true });
    const { delivered, receive, pass, say, rejected } = rejectingPipeline(db);
    await receive("View orders");
    assert.equal(rejected(), 1);
    assert.deepEqual(delivered, []);
    await say("View orders");
    assert.equal(delivered.length, 1, "only the newer reply's text copy arrives");

    const before = rejected();
    const original = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE status = 'dead_letter' ORDER BY created_at LIMIT 1");
    await replayOutboxCommand(db, original!.id, { actorType: "admin", actorId: "fixture" });
    for (let index = 0; index < 4; index += 1) await pass();
    assert.equal(rejected(), before);
    assert.equal(delivered.length, 1);
  });
});

test("tap-only and unnamed controls have nothing to type", () => {
  const bound = bindChoices({ messageType: "interactive", interactive: { type: "button", body: "Pick.", buttons: [
    { id: "delivery:cancel:abc", title: "Cancel delivery" }, { id: "mark_ready", title: "Mark ready" }] } },
  { sessionId: "s", seed: "e", now: new Date().toISOString(), ttlMs: 60_000 })!;
  const ids = (bound.content.interactive as { buttons: Choice[] }).buttons.map((button) => button.id);
  assert.deepEqual(ids.map((id) => typedLabel(bound.offer, id)), [undefined, "Mark ready"]);
});
