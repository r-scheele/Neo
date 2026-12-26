import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder } from "../src/commerce/orders";
import type { ChatIntent, ChatRoleContext } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { initiatePayment } from "../src/shared/payments";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { getChatSession, ingestWhatsAppWebhook, processWhatsAppPaymentWebhook, sendWhatsAppMessage } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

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

    // A newer set of choices supersedes the list even when the records did not change.
    const greeted = await ingest(db, "hello", BUYER);
    assert.ok(choices(greeted).some((item) => CONTROL_ID.test(item.id)), JSON.stringify(choices(greeted)));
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
