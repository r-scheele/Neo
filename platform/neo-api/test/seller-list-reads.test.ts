import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { after, before } from "node:test";

import { createProduct, createProductVariant, getPublicProductPage, getPublicStorefront, sellerCatalogueForStore } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser, getUser, getUsers, type MerchantRecord, type StoreRecord, type UserRecord } from "../src/commerce/commerce";
import { sellerCustomerForMerchant } from "../src/commerce/customers";
import { createOrderFromVariant, getOrder, ordersForMerchant, type OrderRecord } from "../src/commerce/orders";
import { getSellerCustomersPage, getSellerOrderDetailPage, getSellerOrdersPage } from "../src/entry/web";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { OrderStatus } from "../src/shared/domain";
import { paymentForOrder } from "../src/shared/payments";
import { shipmentForOrder } from "../src/shared/shipments";

type Shop = { merchant: MerchantRecord; store: StoreRecord; user: UserRecord };

// One migrated database for the file. Every test makes its own shops and buyers.
let db: AppDatabase;
let lastPhone = 8030000000;
before(async () => {
  db = openTestDatabase();
  await runMigrations(db);
});
after(async () => await db.close());

test("seller catalogue reads every product's variants in one query", async () => {
  const shop = await createShop();
  const other = await createShop();
  await addProduct(shop, [100]);
  await addProduct(other, [100, 200]);
  const one = await traced(() => sellerCatalogueForStore(db, shop.store.id));
  for (const prices of [[], [300, 100, 200], [500, 500, 500, 500, 500, 500, 500, 500]]) await addProduct(shop, prices);
  // Oldest first, which is the reverse of the order they were saved in.
  await db.execute("UPDATE product_variants SET created_at = '2026-07-01T10:00:0' || (9 - right(name, 1)::int) || '.000Z' WHERE product_id IN (SELECT id FROM products WHERE store_id = $1)", [shop.store.id]);
  for (const item of await sellerCatalogueForStore(db, shop.store.id)) {
    assert.deepEqual(item.variants.map((variant) => variant.name), item.variants.map((_, index) => `Size ${item.variants.length - 1 - index}`));
  }
  // Variants saved in the same millisecond must keep the order a read of one product gives them.
  await db.execute("UPDATE product_variants SET created_at = '2026-07-01T10:00:00.000Z' WHERE product_id IN (SELECT id FROM products WHERE store_id = $1)", [shop.store.id]);

  const all = await traced(() => sellerCatalogueForStore(db, shop.store.id));
  const otherCatalogue = await sellerCatalogueForStore(db, other.store.id);

  assert.equal(all.queries.length, one.queries.length);
  assert.equal(all.value.length, 4);
  for (const item of all.value) {
    const variants = await db.query<{ id: string }>("SELECT * FROM product_variants WHERE product_id = $1 ORDER BY created_at ASC", [item.product.id]);
    assert.deepEqual(item.variants.map((variant) => variant.id), variants.map((variant) => variant.id));
    assert.equal(item.product.storeId, shop.store.id);
    assert.equal(item.availableForSale, variants.length * 20);
  }
  assert.deepEqual(all.value.map((item) => item.variants.length).sort(), [0, 1, 3, 8]);
  assert.deepEqual(otherCatalogue.map((item) => item.variants.length), [2]);
});

test("public product page reads the requested product and not the rest of the shop", async () => {
  const shop = await createShop();
  const other = await createShop();
  const wanted = await addProduct(shop, [300, 200, 50]);
  await db.execute("UPDATE product_variants SET status = 'inactive' WHERE id = $1", [wanted.variants[2]]);
  const foreign = await addProduct(other, [100]);
  const draft = await addProduct(shop, [100], { publish: false });
  const soldOut = await addProduct(shop, [100], { stock: 0 });
  for (let index = 0; index < 8; index += 1) await addProduct(shop, [100]);

  const page = await traced(() => getPublicProductPage(db, shop.store.slug, wanted.id));

  assert.equal(page.value?.selected.product.id, wanted.id);
  assert.equal(page.value?.selected.variant.price, 200);
  assert.equal(page.value?.store.id, shop.store.id);
  assert.ok(Math.max(...page.queries.map((query) => query.rows)) <= 2);
  // The other shop's product exists and is for sale, but only at its own address.
  assert.equal((await getPublicProductPage(db, other.store.slug, foreign.id))?.selected.product.id, foreign.id);
  for (const id of [foreign.id, draft.id, soldOut.id, "missing", "", "\0"]) {
    assert.equal(await getPublicProductPage(db, shop.store.slug, id), undefined);
  }
});

test("the storefront and product page both sell the first-added variant when prices tie", async () => {
  const shop = await createShop();
  const untied = await addProduct(shop, [100, 200]);
  const tied: { id: string; variants: string[] }[] = [];
  for (let index = 0; index < 12; index += 1) tied.push(await addProduct(shop, [300, 100, 100, 100, 100, 200]));
  // "Size 3" is the oldest of the tied variants. "Size 0" is older still but costs more.
  await db.execute("UPDATE product_variants SET created_at = '2026-07-01T10:00:0' || CASE name WHEN 'Size 0' THEN '0' WHEN 'Size 3' THEN '1' ELSE '2' END || '.000Z' WHERE product_id = ANY($1::text[])", [tied.map((product) => product.id)]);

  const storefront = await getPublicStorefront(db, shop.store.slug);
  const untiedPage = await traced(() => getPublicProductPage(db, shop.store.slug, untied.id));

  for (const product of tied) {
    const page = await traced(() => getPublicProductPage(db, shop.store.slug, product.id));
    assert.equal(page.value?.selected.variant.id, product.variants[3]);
    assert.equal(storefront?.products.find((listed) => listed.product.id === product.id)?.variant.id, product.variants[3]);
    assert.equal(page.queries.length, untiedPage.queries.length);
  }
  // Variants added in the same moment still have one fixed winner.
  await db.execute("UPDATE product_variants SET created_at = '2026-07-01T10:00:00.000Z' WHERE product_id = ANY($1::text[])", [tied.map((product) => product.id)]);
  for (const product of tied) {
    assert.equal((await getPublicProductPage(db, shop.store.slug, product.id))?.selected.variant.id, product.variants.slice(1, 5).sort()[0]);
  }
});

test("seller orders page reads a fixed number of queries and keeps each order's own records", async () => {
  const shop = await createShop();
  const other = await createShop();
  const buyers = [await createBuyer(), await createBuyer()];
  const product = await addProduct(shop, [100, 200, 300]);
  const foreignProduct = await addProduct(other, [100]);
  await addOrder(shop, buyers[0]!, product.variants, "paid", 1);
  const session = { merchant: shop.merchant, user: shop.user };
  const oneOrder = await traced(() => getSellerOrdersPage(db, session));
  for (const [status, payments] of [["completed", 2], ["cancelled", 0], ["refunded", 1], ["paid", 3], ["ready_for_dispatch", 1]] as const) {
    await addOrder(shop, buyers[payments % 2]!, product.variants, status, payments);
  }
  const foreign = await addOrder(other, buyers[0]!, foreignProduct.variants, "paid", 1);
  const shipped = (await ordersForMerchant(db, shop.merchant.id)).filter((order) => ["completed", "ready_for_dispatch"].includes(order.status));
  for (const order of [...shipped, foreign]) await addShipment(order);

  const all = await traced(() => getSellerOrdersPage(db, session));
  const paid = await traced(() => getSellerOrdersPage(db, session, { filterStatus: "paid" }));

  assert.equal(all.queries.length, oneOrder.queries.length);
  assert.ok(paid.queries.length <= all.queries.length + 1);
  assert.equal(paid.queries.filter((query) => query.sql.includes("FROM orders") && query.rows > 5).length, 0);
  assert.equal(all.value.orders.length, 6);
  assert.deepEqual(paid.value.orders.map((item) => item.order.id), all.value.orders.filter((item) => item.order.status === "paid").map((item) => item.order.id));
  assert.deepEqual(paid.value.statusCounts, all.value.statusCounts);
  assert.deepEqual(all.value.statusCounts, { paid: 2, completed: 1, cancelled: 1, refunded: 1, ready_for_dispatch: 1 });
  for (const item of all.value.orders) {
    assert.deepEqual(item.order, await getOrder(db, item.order.id));
    assert.deepEqual(item.buyer, await getUser(db, item.order.buyerId));
    assert.deepEqual(item.payment, await paymentForOrder(db, item.order.id));
    assert.deepEqual(item.shipment, await shipmentForOrder(db, item.order.id));
    assert.equal(item.order.merchantId, shop.merchant.id);
  }
  assert.deepEqual(all.value.orders.filter((item) => item.shipment).map((item) => item.order.id).sort(), shipped.map((order) => order.id).sort());
  assert.ok(!all.value.orders.some((item) => item.order.id === foreign.id));
  assert.equal(await getSellerOrderDetailPage(db, session, foreign.orderNumber), undefined);
});

test("seller customers page loads the customers once and stays inside the shop", async () => {
  const shop = await createShop();
  const other = await createShop();
  const product = await addProduct(shop, [100]);
  const foreignProduct = await addProduct(other, [100]);
  const shared = await createBuyer();
  await addOrder(shop, shared, product.variants, "paid", 1);
  const session = { merchant: shop.merchant, user: shop.user };
  const oneBuyer = await traced(() => getSellerCustomersPage(db, session));
  await addOrder(shop, shared, product.variants, "completed", 1);
  const unpaid = await createBuyer();
  await addOrder(shop, unpaid, product.variants, "awaiting_payment", 0);
  await addOrder(shop, await createBuyer(), product.variants, "paid", 1);
  const foreignBuyer = await createBuyer();
  await addOrder(other, foreignBuyer, foreignProduct.variants, "paid", 1);
  await addOrder(other, shared, foreignProduct.variants, "paid", 1);

  const all = await traced(() => getSellerCustomersPage(db, session));
  const repeat = await traced(() => getSellerCustomersPage(db, session, { segment: "repeat" }));

  assert.equal(all.queries.length, oneBuyer.queries.length);
  assert.equal(repeat.queries.length, oneBuyer.queries.length);
  assert.equal(all.queries.filter((query) => query.sql.includes("FROM order_items")).length, 1);
  assert.deepEqual(all.value.counts, { all: 3, inactive: 0, repeat: 1, unpaid: 1 });
  assert.deepEqual(repeat.value.counts, all.value.counts);
  assert.equal(all.value.customers[0]?.buyer.id, unpaid.id);
  assert.deepEqual(repeat.value.customers.map((customer) => [customer.buyer.id, customer.totalOrders]), [[shared.id, 2]]);
  assert.ok(all.value.customers.every((customer) => customer.orders.every((order) => order.merchantId === shop.merchant.id && order.buyerId === customer.buyer.id)));
  assert.equal(await sellerCustomerForMerchant(db, shop.merchant.id, foreignBuyer.id), undefined);
  await assert.rejects(getUsers(db, [shared.id, "missing"]), { message: "User not found: missing" });
});

test("orders written earlier in the same transaction are in the merged reads", async () => {
  const shop = await createShop();
  const product = await addProduct(shop, [100]);
  const buyer = await createBuyer();
  await db.transaction(async (transaction) => {
    const order = await addOrder(shop, buyer, product.variants, "paid", 1);
    assert.deepEqual(await ordersForMerchant(transaction, shop.merchant.id), [await getOrder(transaction, order.id)]);
    assert.equal((await sellerCatalogueForStore(transaction, shop.store.id))[0]?.reservedQuantity, 1);
  });
});

test("WhatsApp seller order list and typed actions do not read every order", async () => {
  const shop = await createShop();
  const other = await createShop();
  const product = await addProduct(shop, [100]);
  const foreignProduct = await addProduct(other, [100]);
  const buyer = await createBuyer();
  const paid = await addOrder(shop, buyer, product.variants, "paid", 1);
  const foreign = await addOrder(other, buyer, foreignProduct.variants, "paid", 1);
  const quoteReads = (queries: Query[]) => queries.filter((query) => query.sql.includes("FROM shipment_quotes")).length;
  const few = await traced(() => sellerTurn("list-few", shop.user.phoneNumber, "my orders"));
  for (let index = 0; index < 7; index += 1) await addOrder(shop, buyer, product.variants, "completed", 1);

  const many = await traced(() => sellerTurn("list-many", shop.user.phoneNumber, "my orders"));
  // An action typed before an order is chosen is looked up as an order number.
  const action = await traced(() => sellerTurn("action", shop.user.phoneNumber, "accept order"));
  const foreignTurn = await sellerTurn("pick-foreign", shop.user.phoneNumber, foreign.orderNumber);

  assert.equal(many.value.session.state, "seller_orders_list");
  assert.deepEqual(sellerOrdersState(many.value.session.metadata)?.orderIds, [paid.id]);
  assert.deepEqual(many.value.outboundMessage?.body, few.value.outboundMessage?.body);
  assert.equal(quoteReads(many.queries), quoteReads(few.queries));
  assert.equal(action.value.session.state, "seller_orders_list");
  assert.ok(action.queries.every((query) => !/FROM (orders|order_items)/.test(query.sql) || query.rows <= 1));
  assert.equal(sellerOrdersState(foreignTurn.session.metadata)?.selectedOrderId, undefined);
  assert.equal(foreignTurn.order, undefined);
});

test("WhatsApp seller order list follows each order's delivery quote", async () => {
  const shop = await createShop();
  const product = await addProduct(shop, [100]);
  const buyer = await createBuyer();
  const paid = await addOrder(shop, buyer, product.variants, "paid", 1);
  const unquoted = await addOrder(shop, buyer, product.variants, "ready_for_dispatch", 1);
  const quoted = await addOrder(shop, buyer, product.variants, "ready_for_dispatch", 1);
  const booked = await addOrder(shop, buyer, product.variants, "ready_for_dispatch", 1);
  await addQuote(quoted, "pending");
  await addQuote(booked, "accepted");

  // An action typed before an order is chosen gets the list back, built by separate code.
  const unchosen = await sellerTurn("action-quotes", shop.user.phoneNumber, "accept order");
  const list = await sellerTurn("list-quotes", shop.user.phoneNumber, "my orders");
  // Sellers may type an order number in any case.
  const picked = await sellerTurn("pick-lower-case", shop.user.phoneNumber, paid.orderNumber.toLowerCase());

  const decision = await db.queryOne<{ tool_results_json: string }>("SELECT tool_results_json FROM conversation_decisions WHERE message_event_id = $1", [list.message.id]);
  const facts = (JSON.parse(decision!.tool_results_json) as { results: { result: { orders: { orderId: string; nextAction: string }[] } }[] }).results[0]!.result.orders;
  assert.deepEqual(
    Object.fromEntries(facts.map((fact) => [fact.orderId, fact.nextAction])),
    { [paid.id]: "confirm_stock", [unquoted.id]: "request_dispatch", [quoted.id]: "confirm_dispatch" },
  );
  for (const turn of [unchosen, list]) {
    assert.deepEqual(sellerOrdersState(turn.session.metadata)?.orderIds?.slice().sort(), [paid.id, unquoted.id, quoted.id].sort());
    assert.match(JSON.stringify(turn.outboundMessage?.rawPayload), /Confirm dispatch/);
  }
  assert.equal(sellerOrdersState(picked.session.metadata)?.selectedOrderId, paid.id);
});

type Query = { sql: string; rows: number };

/** Every read, including those inside transactions, because `queryOne` and transactions both go through `query`. */
async function traced<T>(action: () => Promise<T>): Promise<{ value: T; queries: Query[] }> {
  const queries: Query[] = [];
  const query = db.query;
  db.query = async <Row extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
    const rows = await query.call(db, sql, params) as Row[];
    queries.push({ sql, rows: rows.length });
    return rows;
  };
  try {
    return { value: await action(), queries };
  } finally {
    db.query = query;
  }
}

function nextPhoneNumber(): string {
  lastPhone += 1;
  return `+234${lastPhone}`;
}

async function createShop(): Promise<Shop> {
  const phoneNumber = nextPhoneNumber();
  const user = await createUser(db, { phoneNumber, roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: user.id, businessName: `Shop ${phoneNumber}`, category: "fashion", whatsappNumber: phoneNumber, status: "active", verificationStatus: "verified" });
  const store = await createStore(db, { merchantId: merchant.id, name: merchant.businessName, slug: `shop-${phoneNumber.slice(1)}`, status: "active" });
  return { merchant, store, user };
}

async function createBuyer(): Promise<UserRecord> {
  return await createUser(db, { phoneNumber: nextPhoneNumber(), roles: ["buyer"] });
}

async function addProduct(shop: Shop, prices: number[], options: { publish?: boolean; stock?: number } = {}): Promise<{ id: string; variants: string[] }> {
  const product = await createProduct(db, { storeId: shop.store.id, title: "Ankara gown", category: "fashion", basePrice: 100, status: options.publish === false ? "draft" : "published" });
  const variants: string[] = [];
  for (const price of prices) {
    variants.push((await createProductVariant(db, { productId: product.id, sku: randomUUID(), name: `Size ${variants.length}`, price, initialStock: options.stock ?? 20 })).id);
  }
  return { id: product.id, variants };
}

/**
 * One item per variant. The first item and the first payment are the oldest but have the highest ids,
 * so a read that ignores the time gets both wrong. The later ones share a time, so only their ids order them.
 */
async function addOrder(shop: Shop, buyer: UserRecord, variants: string[], status: OrderStatus, payments: number) {
  const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: shop.merchant.id, storeId: shop.store.id, productVariantId: variants[0]!, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
  for (const variant of variants.slice(1)) {
    await db.execute(
      `INSERT INTO order_items (id, order_id, product_id, product_variant_id, title_snapshot, price_snapshot, quantity, return_eligible, created_at)
       SELECT $1, order_id, product_id, $2, 'Later item', price_snapshot, 2, 0, $4 FROM order_items WHERE order_id = $3 LIMIT 1`,
      [`00000000${randomUUID().slice(8)}`, variant, order.id, shiftTime(order.createdAt, 60)],
    );
  }
  for (let index = 0; index < payments; index += 1) {
    const id = index === 0 ? `ffffffff${randomUUID().slice(8)}` : randomUUID();
    await db.execute(
      `INSERT INTO payments (id, order_id, provider, method, status, amount, provider_reference, neo_reference, created_at, updated_at)
       VALUES ($1, $2, 'mock', 'bank_transfer', $3, $4, $1, $1, $5, $5)`,
      [id, order.id, index % 2 ? "failed" : "confirmed", order.total, index === 0 ? shiftTime(order.createdAt, -60) : order.createdAt],
    );
  }
  await db.execute("UPDATE orders SET status = $1 WHERE id = $2", [status, order.id]);
  return await getOrder(db, order.id);
}

function shiftTime(time: string, seconds: number): string {
  return new Date(Date.parse(time) + seconds * 1000).toISOString();
}

async function addDeliveryAddress(order: OrderRecord): Promise<string> {
  return (await createAddress(db, { userId: order.buyerId, recipientName: "Ada Buyer", phoneNumber: "+2348030000000", line1: "1 Marina Road", city: "Lagos", state: "Lagos" })).id;
}

async function addShipment(order: OrderRecord): Promise<void> {
  await db.execute(
    `INSERT INTO shipments (id, order_id, provider, status, pickup_address_id, delivery_address_id, tracking_number, quoted_fee, promised_delivery_window, provider_reference, created_at, updated_at)
     VALUES ($1, $2, 'mock', 'booked', $3, $3, $1, 100, 'Tomorrow', $1, $4, $4)`,
    [randomUUID(), order.id, await addDeliveryAddress(order), order.createdAt],
  );
}

async function addQuote(order: OrderRecord, status: "accepted" | "pending"): Promise<void> {
  await db.execute(
    `INSERT INTO shipment_quotes (id, order_id, provider, provider_reference, fee, currency, promised_delivery_window, pickup_address_id, delivery_address_id, status, expires_at, created_at, updated_at)
     VALUES ($1, $2, 'mock', $1, 100, 'NGN', 'Tomorrow', $3, $3, $4, $5, $6, $6)`,
    [randomUUID(), order.id, await addDeliveryAddress(order), status, shiftTime(new Date().toISOString(), 3600), order.createdAt],
  );
}

function sellerOrdersState(metadata: unknown): { orderIds?: string[]; selectedOrderId?: string } | undefined {
  return (metadata as { sellerOrders?: { orderIds?: string[]; selectedOrderId?: string } }).sellerOrders;
}

async function sellerTurn(eventId: string, fromPhoneNumber: string, body: string) {
  const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber, messageType: "text", body });
  return await ingestWhatsAppWebhook(db, {
    rawBody,
    signature: createMockWhatsAppSignature(rawBody),
    conversationPlanner: {
      name: "seller-orders",
      plan: () => ({ intent: "seller_orders", roleContext: "seller", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "test plan" }),
    },
  });
}
