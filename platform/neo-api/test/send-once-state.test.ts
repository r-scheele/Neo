import "./support/block-network";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { createOrderFromVariant, getOrder, requestOrderRefundByBuyer } from "../src/commerce/orders";
import { deliverPaymentRefundCommand, getPaymentAdjustmentAttempt, queuePaymentRefund } from "../src/commerce/payment-adjustments";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { getOutboxCommand, runDurableWorkerOnce, type OutboxCommand } from "../src/shared/durable-queue";
import {
  createPaystackPaymentProvider, deliverPaymentInitializationCommand, getPayment, initiatePayment, processPaymentWebhook,
  queuePaymentInitialization, type PaymentProvider,
} from "../src/shared/payments";
import { createOutboxWhatsAppProvider, deliverWhatsAppOutboxCommand, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { sendWhatsAppMessage } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

type Handlers = Parameters<typeof runDurableWorkerOnce>[1];

// The real adapters talk to a loopback server that answers every request with 421.
let seen: string[] = [];
const server = createServer((request, response) => {
  request.resume();
  request.on("end", () => { seen.push(`${request.method} ${request.url}`); response.writeHead(421).end(); });
});
let base = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

/** Runs the queue now, then long after every lease and retry delay, when nothing may be claimed again. */
async function drain(db: AppDatabase, handlers: Handlers) {
  const first = (await runDurableWorkerOnce(db, handlers, { workerId: "send-once-state" })).outbox!;
  await runAgain(db, handlers);
  return first;
}

async function runAgain(db: AppDatabase, handlers: Handlers) {
  for (let pass = 0; pass < 3; pass += 1) {
    const again = await runDurableWorkerOnce(db, handlers, { workerId: "send-once-state", now: "2099-01-01T00:00:00.000Z" });
    assert.equal(again.outbox, undefined);
  }
}

test("a queued checkout answered with 421 stays unknown and is not sent again", async () => {
  await withOrder(async (db, { order, buyerId }) => {
    seen = [];
    const provider = createPaystackPaymentProvider({ secretKey: "sk_test_x", baseUrl: base });
    const input = { orderId: order.id, method: "payment_link" as const, provider, actor: { actorType: "user" as const, actorId: buyerId }, traceId: "checkout-421" };
    const payment = await queuePaymentInitialization(db, input);
    const handlers: Handlers = { inbox: () => undefined,
      outbox: (claimed) => deliverPaymentInitializationCommand(db, claimed as Parameters<typeof deliverPaymentInitializationCommand>[1], provider) };
    const command = await drain(db, handlers);

    assert.equal((await queuePaymentInitialization(db, input)).id, payment.id);
    await runAgain(db, handlers);
    assert.deepEqual(seen, ["POST /transaction/initialize"]);
    assert.equal((await getOutboxCommand(db, command.id)).status, "reconciling");
    const current = await getPayment(db, payment.id);
    assert.deepEqual([current.status, current.providerReference], ["pending", `outbox:${command.id}`]);
    assert.equal((await getOrder(db, order.id)).status, "payment_pending");
    assert.equal(await count(db, "payments"), 1);
  });
});

test("a queued refund answered with 421 stays reconciling and is not sent again", async (t) => {
  await withOrder(async (db, { order, buyerId, adminId }) => {
    const paystack = createPaystackPaymentProvider({ secretKey: "sk_test_x", baseUrl: base });
    // The payment itself is taken by the local mock. Only the refund leaves the process.
    const provider: PaymentProvider = { ...paystack, name: "mock",
      getRefundBalance: (currency) => ({ currency, available: 100_000_000, observedAt: new Date().toISOString() }),
      createRefund: (request) => paystack.createRefund!({ ...request, providerTransactionId: "txn-1" }) };
    const started = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyerId } });
    const { payment } = await processPaymentWebhook(db, { payload: { eventId: `confirmed-${started.id}`, providerReference: started.providerReference, status: "confirmed", confirmedAt: new Date().toISOString() } });
    await requestOrderRefundByBuyer(db, { orderId: order.id, buyerId, expectedOrderStatus: "paid", expectedPaymentId: payment.id, expectedPaymentStatus: "confirmed", reason: "Unknown refund" });
    const input = { actor: { actorType: "user" as const, actorId: adminId }, paymentId: payment.id, provider, reason: "Approved", refundsEnabled: true };
    // Payment notices queued so far are not under test.
    await db.execute("UPDATE outbox_commands SET status = 'cancelled' WHERE command_type = 'whatsapp_send'");
    seen = [];
    const queued = await queuePaymentRefund(db, input);
    const handlers: Handlers = { inbox: () => undefined,
      outbox: (claimed) => deliverPaymentRefundCommand(db, claimed as Parameters<typeof deliverPaymentRefundCommand>[1], provider, true) };
    const command = (await runDurableWorkerOnce(db, handlers)).outbox!;
    assert.equal(command.status, "pending");
    assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).status, "reconciling");
    assert.deepEqual(seen, ["POST /refund"]);

    const repeated = await queuePaymentRefund(db, input);
    assert.deepEqual([repeated.attempt.id, repeated.duplicate], [queued.attempt.id, true]);
    // The worker may look up the refund for one day, but must never submit it again.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(command.nextAttemptAt) });
    assert.equal((await runDurableWorkerOnce(db, handlers)).outbox?.status, "pending");
    t.mock.timers.setTime(Date.now() + 24 * 60 * 60_000);
    assert.equal((await runDurableWorkerOnce(db, handlers)).outbox?.status, "reconciling");
    await runAgain(db, handlers);
    assert.ok(seen.length > 1);
    for (const lookup of seen.slice(1)) assert.match(lookup, /^GET \/refund\?/);
    assert.equal((await getOutboxCommand(db, command.id)).status, "reconciling");
    assert.equal((await getPaymentAdjustmentAttempt(db, queued.attempt.id)).status, "reconciling");
    assert.equal((await getPayment(db, payment.id)).status, "confirmed");
    assert.equal(await count(db, "payment_adjustment_attempts"), 1);
    assert.equal(await count(db, "financial_journal_transactions WHERE transaction_type = 'payment_refund'"), 0);
  });
});

test("a queued WhatsApp message answered with 421 stays reconciling and is not sent again", async () => {
  await withOrder(async (db) => {
    seen = [];
    const meta = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "555", graphApiVersion: "v25.0", graphApiBaseUrl: base });
    await sendWhatsAppMessage(db, { toPhoneNumber: "+2348000000045", messageType: "text", body: "Your order was received.",
      provider: createOutboxWhatsAppProvider(db, meta, { sourceEventId: "source-421", aggregateId: "+2348000000045", traceId: "whatsapp-421" }) });
    const handlers: Handlers = { inbox: () => undefined,
      outbox: (claimed) => deliverWhatsAppOutboxCommand(db, claimed as OutboxCommand<WhatsAppSendCommandPayload>, meta) };
    const command = await drain(db, handlers);

    await runAgain(db, handlers);
    assert.deepEqual(seen, ["POST /v25.0/555/messages"]);
    assert.equal((await getOutboxCommand(db, command.id)).status, "reconciling");
    assert.equal(await count(db, "outbox_commands WHERE command_type = 'whatsapp_send'"), 1);
  });
});

async function count(db: AppDatabase, from: string) {
  return (await db.queryOne<{ count: number }>(`SELECT COUNT(*)::int AS count FROM ${from}`))!.count;
}

async function withOrder(run: (db: AppDatabase, fixture: { order: { id: string }; buyerId: string; adminId: string }) => Promise<void>) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const buyer = await createUser(db, { phoneNumber: "+2348011111101", roles: ["buyer"] });
    const owner = await createUser(db, { phoneNumber: "+2348022222202", roles: ["merchant_owner"] });
    const admin = await createUser(db, { phoneNumber: "+2348033333303", roles: ["ops_admin"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Once Store", category: "home", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Once Store", slug: "once-store" });
    const product = await createProduct(db, { storeId: store.id, title: "Once Kettle", category: "home", basePrice: 10_000_00 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "ONCE-1", name: "Default", price: 10_000_00, initialStock: 5 });
    await publishProduct(db, product.id);
    const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: merchant.id, storeId: store.id, productVariantId: variant.id,
      quantity: 1, deliveryFee: 1_000_00, serviceFee: 500_00, actor: { actorType: "user", actorId: buyer.id } });
    await run(db, { order, buyerId: buyer.id, adminId: admin.id });
  } finally {
    await db.close();
  }
}
