import "./support/block-network";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createOrderFromVariant, getOrder } from "../src/commerce/orders";
import { initiatePayment, processPaymentWebhook } from "../src/shared/payments";
import { reconcileProviderCommandSucceeded } from "../src/shared/provider-runtime";
import {
  canTransitionShipmentStatus,
  createShipment,
  createKwikLogisticsProviderFromEnv,
  createSendboxLogisticsProviderFromEnv,
  manualLogisticsProvider,
  mockLogisticsProvider,
  processTrackingWebhook,
  quoteShipment,
  requestShipmentQuote,
  confirmShipmentQuote,
  latestPendingShipmentQuote,
  queueShipmentBooking,
  shipmentForOrder,
  trackingEventsForShipment,
  type LogisticsProvider,
} from "../src/shared/shipments";
import { readEnv } from "../src/shared/env";

test("defines shipment status transitions", () => {
  assert.equal(canTransitionShipmentStatus("quoted", "booked"), true);
  assert.equal(canTransitionShipmentStatus("booked", "in_transit"), true);
  assert.equal(canTransitionShipmentStatus("in_transit", "delivered"), true);
  assert.equal(canTransitionShipmentStatus("delivered", "in_transit"), false);
});

test("mock logistics provider satisfies provider contract", async () => {
  await assertLogisticsProviderContract(mockLogisticsProvider);
});

test("manual logistics disables automated dispatch without using a mock provider", async () => {
  const address = { id: "address-1", recipientName: "Neo Buyer", phoneNumber: "+2348012345678", line1: "1 Test Street", city: "Lagos", state: "Lagos", country: "Nigeria" };
  await assert.rejects(
    async () => manualLogisticsProvider.quoteShipment({ orderId: "order-1", orderNumber: "NEO-20260712-MANUAL", pickup: address, delivery: address, currency: "NGN", totalValue: 50_000_00, weightKg: 2 }),
    /Automated delivery is unavailable/,
  );
});

test("Kwik provider normalizes quote, booking, signed webhook, and status", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; body?: string }> = [];
  const responses = [
    { status: 200, data: { access_token: "secret-access-token", vendor_details: { vendor_id: 7, user_id: 8 } } },
    { status: 200, data: [{ vehicle_id: 12 }] },
    { status: 200, data: { quote_id: "quote-1", per_task_cost: 2500, delivery_window: "Today, 2-6 PM", access_token: "must-not-persist" } },
    { status: 200, data: { delivery_charge_by_buyer: 2, DELIVERY_CHARGE: 2500, COLLECT_ON_DELIVERY: 0, SURGE_PRICING: 0 } },
    { status: 200, data: { job_id: "job-1", unique_order_id: "NEO-20260704-ABC123", tracking_url: "https://kwik.example/track/job-1" } },
  ];
  globalThis.fetch = (async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? await new Response(init.body).text() : undefined });
    return new Response(JSON.stringify(responses.shift()), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const env = { ...readEnv({ DATABASE_URL: "postgresql://neo:neo@localhost:5432/neo_test" }), MOCK_LOGISTICS_PROVIDER: false, LOGISTICS_PROVIDER: "kwik", KWIK_API_BASE_URL: "https://staging-api-test.kwik.delivery", KWIK_CLIENT_ID: "merchant@example.com", KWIK_CLIENT_SECRET: "password", KWIK_WEBHOOK_SECRET: "webhook-secret" };
    const provider = createKwikLogisticsProviderFromEnv(env);
    const address = { id: "address-1", recipientName: "Neo Buyer", phoneNumber: "+2348012345678", line1: "1 Test Street", city: "Lagos", state: "Lagos", country: "Nigeria" };
    const quote = await provider.quoteShipment({ orderId: "order-1", orderNumber: "NEO-20260704-ABC123", pickup: address, delivery: address, currency: "NGN", totalValue: 50_000_00, weightKg: 2 });
    const booking = await provider.createShipment({ orderId: "order-1", orderNumber: "NEO-20260704-ABC123", pickup: address, delivery: address, quote, totalValue: 50_000_00, weightKg: 2 });

    assert.equal(quote.fee, 250_000);
    assert.equal(JSON.stringify(quote.rawPayload).includes("secret-access-token"), false);
    assert.equal(booking.trackingNumber, "NEO-20260704-ABC123");
    assert.match(calls[0]?.url ?? "", /vendor_login/);
    assert.match(calls[2]?.url ?? "", /send_payment_for_task/);
    assert.match(calls[3]?.url ?? "", /get_bill_breakdown/);
    assert.match(calls[4]?.url ?? "", /create_task_via_vendor/);

    const raw = JSON.stringify({ id: "event-1", data: { unique_order_id: booking.trackingNumber, job_status: 2 } });
    const signature = createHmac("sha256", "webhook-secret").update(raw).digest("hex");
    assert.equal(provider.verifyWebhook?.(raw, signature), true);
    assert.equal(provider.verifyWebhook?.(raw, "bad"), false);
    assert.equal(provider.parseTrackingWebhook(JSON.parse(raw)).status, "delivered");
    assert.equal(provider.parseTrackingWebhook({ id: "event-unknown", data: { unique_order_id: booking.trackingNumber, job_status: 999 } }).ignored, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Sendbox provider quotes, books, authenticates callbacks, and normalizes tracking", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; authorization?: string; body?: Record<string, unknown> }> = [];
  const responses = [
    { rates: [{ key: "rate-expensive", fee: 3500, delivery_eta_string: "2-3 days", service_code: "standard" }, { key: "rate-best", rate_card_id: "card-2", fee: 2500, delivery_eta_string: "Next day", service_code: "express" }] },
    { id: "shipment-1", tracking_code: "SBX-TRACK-1", status_code: "pending", tracking_url: "https://sendbox.co/tracking/SBX-TRACK-1" },
  ];
  globalThis.fetch = (async (url, init) => {
    calls.push({
      url: String(url),
      authorization: new Headers(init?.headers).get("authorization") ?? undefined,
      body: init?.body ? JSON.parse(await new Response(init.body).text()) as Record<string, unknown> : undefined,
    });
    return new Response(JSON.stringify(responses.shift()), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const webhookSecret = "sendbox-webhook-secret";
    const env = { ...readEnv({ DATABASE_URL: "postgresql://neo:neo@localhost:5432/neo_test" }), APP_URL: "https://app.neo.example", API_URL: "https://api.neo.example", MOCK_LOGISTICS_PROVIDER: false, LOGISTICS_PROVIDER: "sendbox", SENDBOX_API_BASE_URL: "https://sandbox.staging.sendbox.co", SENDBOX_API_KEY: "sendbox-token", SENDBOX_WEBHOOK_SECRET: webhookSecret };
    const provider = createSendboxLogisticsProviderFromEnv(env);
    const address = { id: "address-1", recipientName: "Neo Buyer", phoneNumber: "+2348012345678", line1: "1 Test Street", city: "Lagos", state: "Lagos", country: "Nigeria" };
    const request = { orderId: "order-1", orderNumber: "NEO-20260704-ABC123", pickup: address, delivery: address, currency: "NGN" as const, totalValue: 50_000_00, weightKg: 2 };
    const quote = await provider.quoteShipment(request);
    const booking = await provider.createShipment({ ...request, quote });

    assert.equal(quote.providerReference, "rate-best");
    assert.equal(quote.fee, 250_000);
    assert.equal(booking.trackingNumber, "SBX-TRACK-1");
    assert.equal(booking.status, "booked");
    assert.equal(calls[0]?.url, "https://sandbox.staging.sendbox.co/shipping/shipment_delivery_quote");
    assert.equal(calls[1]?.url, "https://sandbox.staging.sendbox.co/shipping/shipments");
    assert.equal(calls[0]?.authorization, "sendbox-token");
    assert.equal((calls[0]?.body?.origin as Record<string, unknown>).street, "1 Test Street");
    assert.equal(calls[0]?.body?.region, "NG");
    assert.equal(calls[0]?.body?.weight, 2);
    assert.equal(calls[0]?.body?.total_value, 50_000);
    assert.equal(calls[1]?.body?.rate_card_id, "card-2");
    assert.match(String(calls[1]?.body?.callback_url), /^https:\/\/api\.neo\.example\/webhooks\/sendbox\?token=/);

    const raw = JSON.stringify({ event_id: "event-1", data: { tracking_code: booking.trackingNumber, status_code: "completed", updated_at: "2026-07-12T10:00:00.000Z" } });
    const callbackToken = createHmac("sha256", webhookSecret).update("sendbox:webhook").digest("hex");
    assert.equal(provider.verifyWebhook?.(raw, callbackToken), true);
    assert.equal(provider.verifyWebhook?.(raw, "bad"), false);
    assert.equal(provider.parseTrackingWebhook(JSON.parse(raw)).status, "delivered");
    assert.equal(provider.parseTrackingWebhook({ event_id: "event-2", data: { tracking_code: booking.trackingNumber, status_code: "mystery" } }).ignored, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("quotes and creates a shipment for a paid order", async () => {
  await withShipmentFixture({ pay: true }, async (db, fixture) => {
    const quote = await quoteShipment(db, {
      orderId: fixture.orderId,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: fixture.deliveryAddressId,
    });
    const shipment = await createShipment(db, {
      orderId: fixture.orderId,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: fixture.deliveryAddressId,
      quote,
      actor: { actorType: "user", actorId: fixture.merchantOwnerId },
    });
    const order = await getOrder(db, fixture.orderId);
    const shipmentLogs = await auditLogsForEntity(db, "shipment", shipment.id);
    const orderLogs = await auditLogsForEntity(db, "order", fixture.orderId);

    assert.equal(quote.fee, 2_500_00);
    assert.equal(shipment.provider, "mock");
    assert.equal(shipment.status, "booked");
    assert.equal(shipment.quotedFee, quote.fee);
    assert.ok(shipment.trackingNumber);
    assert.equal(order.status, "accepted");
    assert.equal(order.shipmentId, shipment.id);
    assert.equal((await shipmentForOrder(db, fixture.orderId))?.id, shipment.id);
    assert.equal(shipmentLogs[0]?.action, "shipment.created");
    assert.equal(orderLogs.at(-1)?.action, "order.status_changed");
    assert.match(orderLogs.at(-1)?.after_snapshot ?? "", /"shipmentId"/);
  });
});

test("does not create a shipment for an unpaid order", async () => {
  await withShipmentFixture({ pay: false }, async (db, fixture) => {
    await assert.rejects(
      async () =>
        await createShipment(db, {
          orderId: fixture.orderId,
          pickupAddressId: fixture.pickupAddressId,
          deliveryAddressId: fixture.deliveryAddressId,
          actor: { actorType: "user", actorId: fixture.merchantOwnerId },
        }),
      /Cannot create shipment for order in awaiting_payment status/,
    );
  });
});

test("persists a quote and books only after explicit confirmation", async () => {
  await withShipmentFixture({ pay: true }, async (db, fixture) => {
    const actor = { actorType: "user" as const, actorId: fixture.merchantOwnerId };
    const quote = await requestShipmentQuote(db, { orderId: fixture.orderId, pickupAddressId: fixture.pickupAddressId, deliveryAddressId: fixture.deliveryAddressId, actor });
    assert.equal(quote.status, "pending");
    assert.equal(await shipmentForOrder(db, fixture.orderId), undefined);
    assert.equal((await latestPendingShipmentQuote(db, fixture.orderId))?.id, quote.id);

    const shipment = await confirmShipmentQuote(db, { quoteId: quote.id, orderId: fixture.orderId, actor });
    assert.equal(shipment.status, "booked");
    assert.equal((await shipmentForOrder(db, fixture.orderId))?.id, shipment.id);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM shipment_quotes WHERE id = $1", [quote.id]))?.status, "accepted");
    assert.equal((await confirmShipmentQuote(db, { quoteId: quote.id, orderId: fixture.orderId, actor })).id, shipment.id);
  });
});

test("expired shipment quote cannot book", async () => {
  await withShipmentFixture({ pay: true }, async (db, fixture) => {
    const actor = { actorType: "user" as const, actorId: fixture.merchantOwnerId };
    const quote = await requestShipmentQuote(db, { orderId: fixture.orderId, pickupAddressId: fixture.pickupAddressId, deliveryAddressId: fixture.deliveryAddressId, actor });
    await db.execute("UPDATE shipment_quotes SET expires_at = $1 WHERE id = $2", ["2020-01-01T00:00:00.000Z", quote.id]);
    await assert.rejects(async () => await confirmShipmentQuote(db, { quoteId: quote.id, orderId: fixture.orderId, actor }), /expired/);
    assert.equal(await shipmentForOrder(db, fixture.orderId), undefined);
  });
});

test("queued courier booking is stable per accepted quote and makes no inline provider call", async () => {
  await withShipmentFixture({ pay: true }, async (db, fixture) => {
    let bookingCalls = 0;
    const provider: LogisticsProvider = {
      ...mockLogisticsProvider,
      createShipment(request) { bookingCalls += 1; return mockLogisticsProvider.createShipment(request); },
    };
    const actor = { actorType: "user" as const, actorId: fixture.merchantOwnerId };
    const quote = await requestShipmentQuote(db, { orderId: fixture.orderId, pickupAddressId: fixture.pickupAddressId, deliveryAddressId: fixture.deliveryAddressId, actor });
    const first = await queueShipmentBooking(db, { quoteId: quote.id, orderId: fixture.orderId, provider, actor, traceId: "trace-courier-1" });
    const duplicate = await queueShipmentBooking(db, { quoteId: quote.id, orderId: fixture.orderId, provider, actor, traceId: "trace-courier-1" });
    assert.equal(duplicate.id, first.id);
    assert.equal(first.idempotencyKey, `logistics_book:${quote.id}`);
    assert.equal(bookingCalls, 0);
    assert.equal(await shipmentForOrder(db, fixture.orderId), undefined);
    assert.equal((await latestPendingShipmentQuote(db, fixture.orderId))?.status, "accepted");
  });
});

test("courier reconciliation restores a provider-success booking before completing the command", async () => {
  await withShipmentFixture({ pay: true }, async (db, fixture) => {
    const actor = { actorType: "user" as const, actorId: fixture.merchantOwnerId };
    const quote = await requestShipmentQuote(db, { orderId: fixture.orderId, pickupAddressId: fixture.pickupAddressId, deliveryAddressId: fixture.deliveryAddressId, actor });
    const command = await queueShipmentBooking(db, { quoteId: quote.id, orderId: fixture.orderId, provider: mockLogisticsProvider, actor, traceId: "trace-courier-reconcile" });
    const response = { providerReference: "courier-reconciled-1", trackingNumber: "TRACK-RECONCILED-1", status: "booked",
      quotedFee: quote.fee, promisedDeliveryWindow: quote.promisedDeliveryWindow };
    await db.execute("UPDATE outbox_commands SET status = 'reconciling', reconciliation_status = 'pending', provider_reference = $1, response_json = $2 WHERE id = $3",
      [response.providerReference, JSON.stringify(response), command.id]);

    const reconciled = await reconcileProviderCommandSucceeded(db, command.id, {
      actor: { actorType: "admin", actorId: "ops-1" }, note: "Confirmed in courier dashboard",
    });

    assert.equal(reconciled.status, "completed");
    assert.equal(reconciled.reconciliationStatus, "succeeded");
    assert.equal((await shipmentForOrder(db, fixture.orderId))?.providerReference, response.providerReference);
    assert.equal((await shipmentForOrder(db, fixture.orderId))?.trackingNumber, response.trackingNumber);
  });
});

test("tracking webhook updates shipment and order state", async () => {
  await withShipmentFixture({ pay: true }, async (db, fixture) => {
    const shipment = await createShipment(db, {
      orderId: fixture.orderId,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: fixture.deliveryAddressId,
      actor: { actorType: "user", actorId: fixture.merchantOwnerId },
    });
    const result = await processTrackingWebhook(db, {
      payload: {
        eventId: "ship-event-1",
        trackingNumber: shipment.trackingNumber,
        status: "in_transit",
        description: "Package is moving through Lagos",
        location: "Lagos",
        occurredAt: "2026-07-04T13:00:00.000Z",
      },
    });
    const events = await trackingEventsForShipment(db, shipment.id);
    const shipmentLogs = await auditLogsForEntity(db, "shipment", shipment.id);

    assert.equal(result.duplicate, false);
    assert.equal(result.shipment.status, "in_transit");
    assert.equal(result.order.status, "in_transit");
    assert.equal(result.trackingEvent?.description, "Package is moving through Lagos");
    assert.equal(events.length, 1);
    assert.equal(events[0]?.location, "Lagos");
    assert.deepEqual(
      shipmentLogs.map((log) => log.action),
      ["shipment.created", "shipment.status_changed"],
    );
  });
});

test("duplicate tracking webhooks do not duplicate side effects", async () => {
  await withShipmentFixture({ pay: true }, async (db, fixture) => {
    const shipment = await createShipment(db, {
      orderId: fixture.orderId,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: fixture.deliveryAddressId,
      actor: { actorType: "user", actorId: fixture.merchantOwnerId },
    });
    const payload = {
      eventId: "ship-event-duplicate",
      trackingNumber: shipment.trackingNumber,
      status: "delivered",
      description: "Delivered to buyer",
    };

    await processTrackingWebhook(db, { payload });
    const firstShipmentLogs = (await auditLogsForEntity(db, "shipment", shipment.id)).length;
    const firstOrderLogs = (await auditLogsForEntity(db, "order", fixture.orderId)).length;
    const duplicate = await processTrackingWebhook(db, { payload });
    const webhookEvents = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM shipment_webhook_events");
    assert.ok(webhookEvents);

    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.shipment.status, "delivered");
    assert.equal(duplicate.order.status, "delivered");
    assert.equal((await trackingEventsForShipment(db, shipment.id)).length, 1);
    assert.equal((await auditLogsForEntity(db, "shipment", shipment.id)).length, firstShipmentLogs);
    assert.equal((await auditLogsForEntity(db, "order", fixture.orderId)).length, firstOrderLogs);
    assert.equal(webhookEvents.count, 1);
  });
});

test("unknown provider tracking status is recorded and audited without mutating state", async () => {
  await withShipmentFixture({ pay: true }, async (db, fixture) => {
    const shipment = await createShipment(db, { orderId: fixture.orderId, pickupAddressId: fixture.pickupAddressId, deliveryAddressId: fixture.deliveryAddressId, actor: { actorType: "user", actorId: fixture.merchantOwnerId } });
    const provider: LogisticsProvider = { ...mockLogisticsProvider, parseTrackingWebhook: () => ({ eventId: "ignored-1", trackingNumber: shipment.trackingNumber, ignored: true, description: "Unsupported status ignored", rawPayload: { status: "mystery" } }) };
    const result = await processTrackingWebhook(db, { provider, payload: { status: "mystery" } });
    assert.equal(result.shipment.status, "booked");
    assert.equal(result.trackingEvent, undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM shipment_webhook_events WHERE provider_event_id = 'ignored-1'"))?.count, 1);
    assert.equal((await auditLogsForEntity(db, "shipment", shipment.id)).at(-1)?.action, "shipment.webhook_ignored");
  });
});

async function assertLogisticsProviderContract(provider: LogisticsProvider): Promise<void> {
  const address = { id: "address-1", recipientName: "Neo Buyer", phoneNumber: "+2348012345678", line1: "1 Test Street", city: "Lagos", state: "Lagos", country: "Nigeria" };
  const quote = await provider.quoteShipment({
    orderId: "order-1",
    orderNumber: "NEO-20260704-ABC123",
    pickup: { ...address, id: "pickup-1" },
    delivery: { ...address, id: "delivery-1" },
    currency: "NGN",
    totalValue: 50_000_00,
    weightKg: 2,
  });
  const booking = await provider.createShipment({
    orderId: "order-1",
    orderNumber: "NEO-20260704-ABC123",
    pickup: { ...address, id: "pickup-1" },
    delivery: { ...address, id: "delivery-1" },
    quote,
    totalValue: 50_000_00,
    weightKg: 2,
  });
  const event = provider.parseTrackingWebhook({
    eventId: "evt-1",
    trackingNumber: booking.trackingNumber,
    status: "in_transit",
  });

  assert.equal(provider.name, "mock");
  assert.equal(quote.currency, "NGN");
  assert.equal(booking.status, "booked");
  assert.equal(booking.quotedFee, quote.fee);
  assert.equal(event.trackingNumber, booking.trackingNumber);
  assert.equal(event.status, "in_transit");
}

async function withShipmentFixture(
  options: { pay: boolean },
  fn: (
    db: AppDatabase,
    fixture: {
      buyerId: string;
      merchantOwnerId: string;
      merchantId: string;
      storeId: string;
      pickupAddressId: string;
      deliveryAddressId: string;
      orderId: string;
    },
  ) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-shipments-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    const buyer = await createUser(db, {
      phoneNumber: "+2348011111111",
      roles: ["buyer"],
    });
    const owner = await createUser(db, {
      phoneNumber: "+2348022222222",
      roles: ["merchant_owner"],
    });
    const pickupAddress = await createAddress(db, {
      userId: owner.id,
      recipientName: "Ada Store",
      phoneNumber: owner.phoneNumber,
      line1: "12 Market Road",
      city: "Ikeja",
      state: "Lagos",
    });
    const deliveryAddress = await createAddress(db, {
      userId: buyer.id,
      recipientName: "Ada Buyer",
      phoneNumber: buyer.phoneNumber,
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Ada Store",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
      pickupAddressId: pickupAddress.id,
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Ada Store",
      slug: `ada-store-${Math.random().toString(36).slice(2)}`,
    });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Ankara Dress",
      category: "fashion",
      basePrice: 25_000_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: `ANK-${Math.random().toString(36).slice(2)}`,
      name: "Small",
      price: 25_000_00,
      initialStock: 5,
    });

    await publishProduct(db, product.id);

    const order = await createOrderFromVariant(db, {
      buyerId: buyer.id,
      merchantId: merchant.id,
      storeId: store.id,
      productVariantId: variant.id,
      quantity: 1,
      deliveryFee: 2_500_00,
      actor: { actorType: "user", actorId: buyer.id },
    });

    if (options.pay) {
      const payment = await initiatePayment(db, {
        orderId: order.id,
        actor: { actorType: "user", actorId: buyer.id },
      });

      await processPaymentWebhook(db, {
        payload: {
          eventId: `payment-${Math.random().toString(36).slice(2)}`,
          providerReference: payment.providerReference,
          status: "confirmed",
        },
      });
    }

    await fn(db, {
      buyerId: buyer.id,
      merchantOwnerId: owner.id,
      merchantId: merchant.id,
      storeId: store.id,
      pickupAddressId: pickupAddress.id,
      deliveryAddressId: deliveryAddress.id,
      orderId: order.id,
    });
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
