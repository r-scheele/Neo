import "./support/block-network";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import { latestReturnCaseForOrder } from "../src/commerce/disputes";
import type { RuntimeEnv } from "../src/shared/env";
import { getOrder } from "../src/commerce/orders";
import { paymentForOrder, processPaymentWebhook } from "../src/shared/payments";
import { createShipment, processTrackingWebhook, trackingEventsForShipment } from "../src/shared/shipments";

test("Phase 3 buyer web fallback flow opens product, checks out, tracks, and raises dispute", async () => {
  await withPhase3Db(async (db) => {
    const fixture = await createStoreFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const productResponse = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${fixture.productId}`);
      const productBody = await productResponse.text();

      assert.equal(productResponse.status, 200);
      assert.match(productBody, /Lagos Glow Wig/);
      assert.match(productBody, /Order now/);

      const checkoutResponse = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          buyerName: "Ada Buyer",
          phoneNumber: "+2348090001111",
          line1: "4 Buyer Street",
          city: "Yaba",
          state: "Lagos",
          paymentMethod: "bank_transfer",
        }),
      });
      const checkoutBody = await checkoutResponse.text();

      assert.equal(checkoutResponse.status, 201);
      assert.match(checkoutBody, /Order created/);
      assert.match(checkoutBody, /Track order/);

      const order = await latestOrder(db);
      const payment = await paymentForOrder(db, order.id);
      assert.ok(payment);
      assert.equal(order.status, "payment_pending");

      await processPaymentWebhook(db, {
        payload: {
          eventId: "phase3-payment-confirmed",
          providerReference: payment.providerReference,
          status: "confirmed",
          confirmedAt: "2026-07-05T10:00:00.000Z",
          payerName: "Ada Buyer",
        },
      });

      const lockedTrackingResponse = await fetch(`${baseUrl}/orders/${order.orderNumber}`);
      const lockedTrackingBody = await lockedTrackingResponse.text();
      const buyerCookie = await buyerOrderCookieFor(db, baseUrl, order.orderNumber, "+2348090001111");
      const paidTrackingResponse = await fetch(`${baseUrl}/orders/${order.orderNumber}`, { headers: { cookie: buyerCookie } });
      const paidTrackingBody = await paidTrackingResponse.text();

      assert.equal(lockedTrackingResponse.status, 200);
      assert.match(lockedTrackingBody, /Secure order access/);
      assert.doesNotMatch(lockedTrackingBody, /Payment confirmed/);
      assert.equal(paidTrackingResponse.status, 200);
      assert.match(paidTrackingBody, /Payment confirmed/);
      assert.match(paidTrackingBody, /Report an issue/);

      const deliveryAddressId = await latestAddressIdForUser(db, order.buyerId);
      const shipment = await createShipment(db, {
        orderId: order.id,
        pickupAddressId: fixture.pickupAddressId,
        deliveryAddressId,
        actor: { actorType: "user", actorId: fixture.ownerId },
      });
      await processTrackingWebhook(db, {
        payload: {
          eventId: "phase3-delivered",
          trackingNumber: shipment.trackingNumber,
          status: "delivered",
          description: "Delivered to buyer",
          location: "Yaba",
          occurredAt: "2026-07-05T14:00:00.000Z",
        },
      });

      const deliveredTrackingResponse = await fetch(`${baseUrl}/orders/${order.orderNumber}`, { headers: { cookie: buyerCookie } });
      const deliveredTrackingBody = await deliveredTrackingResponse.text();

      assert.equal(deliveredTrackingResponse.status, 200);
      assert.match(deliveredTrackingBody, /Delivered to buyer/);
      assert.match(deliveredTrackingBody, /Report an issue/);
      assert.deepEqual(
        (await trackingEventsForShipment(db, shipment.id)).map((event) => event.status),
        ["delivered"],
      );

      const disputePageResponse = await fetch(`${baseUrl}/orders/${order.orderNumber}/dispute`, { headers: { cookie: buyerCookie } });
      const disputePageBody = await disputePageResponse.text();

      assert.equal(disputePageResponse.status, 200);
      assert.match(disputePageBody, /Report an issue/);
      assert.match(disputePageBody, /Add evidence photo or video/);

      const disputeResponse = await fetch(`${baseUrl}/orders/${order.orderNumber}/dispute`, {
        method: "POST",
        headers: { cookie: buyerCookie },
        body: disputeEvidenceForm({
          buyerPhoneNumber: "+2348090001111",
          issueType: "damaged",
          buyerClaim: "The item arrived damaged.",
        }),
      });
      const disputeBody = await disputeResponse.text();
      const disputedOrder = await getOrder(db, order.id);
      const returnCase = await latestReturnCaseForOrder(db, order.id);

      assert.equal(disputeResponse.status, 201);
      assert.match(disputeBody, /Case opened/);
      assert.match(disputeBody, /WhatsApp support/);
      assert.equal(disputedOrder.status, "disputed");
      assert.ok(returnCase);
      assert.equal(returnCase.status, "opened");
      assert.match(returnCase.evidenceUrls[0] ?? "", /^\/uploads\/[0-9a-f-]{36}$/);
      assert.equal((await auditLogsForEntity(db, "return_case", returnCase.id)).at(-1)?.action, "return_case.opened");
    } finally {
      await close(server);
    }
  });
});

const testEnv: RuntimeEnv = {
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1:3000",
  DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
  RUN_LIVE_INTEGRATION_TESTS: false,
  MOCK_WHATSAPP_PROVIDER: true,
  MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true,
  MOCK_IDENTITY_PROVIDER: true,
  MOCK_UPLOAD_PROVIDER: true,
  AUTH_SESSION_SECRET: "phase3-session-secret",
};

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

function disputeEvidenceForm(input: { buyerClaim: string; buyerPhoneNumber: string; issueType: string }): FormData {
  const form = new FormData();
  form.set("buyerPhoneNumber", input.buyerPhoneNumber);
  form.set("issueType", input.issueType);
  form.set("buyerClaim", input.buyerClaim);
  form.set("evidenceFile", new Blob([PNG_BYTES], { type: "image/png" }), "phase3-damage.png");
  return form;
}

async function createStoreFixture(db: AppDatabase) {
  const owner = await createUser(db, {
    phoneNumber: "+2348012345678",
    roles: ["merchant_owner"],
    name: "Ada Seller",
  });
  const pickupAddress = await createAddress(db, {
    userId: owner.id,
    recipientName: "Ada Beauty Store",
    phoneNumber: owner.phoneNumber,
    line1: "12 Beauty Market Road",
    city: "Ikeja",
    state: "Lagos",
  });
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id,
    businessName: "Ada Beauty Store",
    category: "beauty",
    whatsappNumber: owner.phoneNumber,
    pickupAddressId: pickupAddress.id,
    verificationStatus: "verified",
    kycLevel: "basic",
    status: "active",
  });
  const store = await createStore(db, {
    merchantId: merchant.id,
    name: "Ada Beauty Store",
    slug: `ada-beauty-store-${merchant.id.slice(0, 8)}`,
    description: "Beauty picks with confirmed stock and WhatsApp support.",
    status: "active",
  });
  const product = await createProduct(db, {
    storeId: store.id,
    title: "Lagos Glow Wig",
    description: "Soft black wig ready for Lagos dispatch.",
    category: "beauty",
    images: ["https://cdn.example/wig.jpg"],
    basePrice: 18_500_00,
  });

  await createProductVariant(db, {
    productId: product.id,
    sku: `WIG-${product.id.slice(0, 8)}`,
    name: "Default",
    price: 18_500_00,
    initialStock: 5,
  });
  await publishProduct(db, product.id);

  return {
    ownerId: owner.id,
    storeSlug: store.slug,
    productId: product.id,
    pickupAddressId: pickupAddress.id,
  };
}

async function withPhase3Db(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-phase3-e2e-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function latestOrder(db: AppDatabase) {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM orders ORDER BY created_at DESC, id DESC LIMIT 1");
  assert.ok(row);
  return await getOrder(db, row.id);
}

async function latestAddressIdForUser(db: AppDatabase, userId: string): Promise<string> {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM addresses WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1", [userId]);
  assert.ok(row);
  return row.id;
}

async function buyerOrderCookieFor(db: AppDatabase, baseUrl: string, orderNumber: string, phoneNumber: string): Promise<string> {
  const claimResponse = await fetch(`${baseUrl}/orders/${orderNumber}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ phoneNumber }),
  });
  assert.equal(claimResponse.status, 202);

  const outbound = await db.queryOne<{ raw_payload: string }>("SELECT raw_payload FROM message_events WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1");
  const token = outbound ? JSON.stringify(JSON.parse(outbound.raw_payload)).match(/token=([^"\\]+)/)?.[1] : undefined;
  assert.ok(token);

  const verifyResponse = await fetch(`${baseUrl}/orders/${orderNumber}/verify?token=${token}`, { redirect: "manual" });
  const cookie = verifyResponse.headers.get("set-cookie");

  assert.equal(verifyResponse.status, 303);
  assert.ok(cookie);

  return cookie.split(";")[0] ?? "";
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
