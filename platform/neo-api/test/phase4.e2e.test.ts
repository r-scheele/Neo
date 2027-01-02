import "./support/block-network";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import { getOrder } from "../src/commerce/orders";
import { paymentForOrder, processPaymentWebhook } from "../src/shared/payments";
import { shipmentForOrder } from "../src/shared/shipments";

test("Phase 4 seller dashboard flow creates product, processes order, views payout, and sends follow-up", async () => {
  await withPhase4Db(async (db) => {
    const fixture = await createSellerFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const dashboardResponse = await fetch(`${baseUrl}/seller`, { headers: { cookie } });
      const dashboardBody = await dashboardResponse.text();

      assert.equal(dashboardResponse.status, 200);
      assert.match(dashboardBody, /Onboarding checklist/);
      assert.match(dashboardBody, /0 live products/);
      const csrfToken = await csrfTokenForPath(baseUrl, "/seller/catalogue", cookie);

      const createProductResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          intent: "create_draft",
          title: "Phase Four Dress",
          category: "fashion",
          description: "Ready-to-wear dress for weekend events.",
          priceNaira: "32000",
          stock: "4",
          variantName: "Medium",
          sku: "PH4-DRESS-MED",
        }),
        redirect: "manual",
      });

      assert.equal(createProductResponse.status, 303);
      assert.equal(createProductResponse.headers.get("location"), "/seller/catalogue?notice=draft_saved");

      const product = await db.queryOne<{ id: string; status: string }>("SELECT id, status FROM products WHERE title = $1", ["Phase Four Dress"]);
      assert.ok(product);
      assert.equal(product.status, "draft");
      const publicationReview = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "review_publish", productId: product.id }),
      });
      const publicationBody = await publicationReview.text();
      const publicationToken = publicationBody.match(/name="publicationToken" value="([^"]+)"/)?.[1];
      assert.equal(publicationReview.status, 200);
      assert.ok(publicationToken);
      const publishResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "publish", productId: product.id, publicationToken }),
        redirect: "manual",
      });
      assert.equal(publishResponse.status, 303);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM products WHERE id = $1", [product.id]))?.status, "published");

      const refreshedDashboardResponse = await fetch(`${baseUrl}/seller`, { headers: { cookie } });
      const refreshedDashboardBody = await refreshedDashboardResponse.text();
      assert.equal(refreshedDashboardResponse.status, 200);
      assert.match(refreshedDashboardBody, /5 of 6 complete/);
      assert.match(refreshedDashboardBody, /1 live product/);

      const checkoutResponse = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${product.id}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          buyerName: "Phase Buyer",
          phoneNumber: "+2348094441111",
          line1: "4 Buyer Street",
          city: "Yaba",
          state: "Lagos",
          paymentMethod: "bank_transfer",
        }),
      });
      const checkoutBody = await checkoutResponse.text();

      assert.equal(checkoutResponse.status, 201);
      assert.match(checkoutBody, /Order created/);

      const order = await latestOrder(db);
      const payment = await paymentForOrder(db, order.id);
      assert.ok(payment);

      await processPaymentWebhook(db, {
        payload: {
          eventId: `phase4-payment-${order.id}`,
          providerReference: payment.providerReference,
          status: "confirmed",
          confirmedAt: "2026-07-05T10:00:00.000Z",
        },
      });

      const ordersResponse = await fetch(`${baseUrl}/seller/orders`, { headers: { cookie } });
      const ordersBody = await ordersResponse.text();

      assert.equal(ordersResponse.status, 200);
      assert.match(ordersBody, new RegExp(order.orderNumber));
      assert.match(ordersBody, /View detail/);

      const orderDetailResponse = await fetch(`${baseUrl}/seller/orders/${order.orderNumber}`, { headers: { cookie } });
      const orderDetailBody = await orderDetailResponse.text();
      assert.match(orderDetailBody, /Accept order/);
      const acceptanceReview = await fetch(`${baseUrl}/seller/orders/${order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "accept_order" }),
      });
      const acceptanceBody = await acceptanceReview.text();
      const acceptanceToken = acceptanceBody.match(/name="acceptanceToken" value="([^"]+)"/)?.[1];
      assert.equal(acceptanceReview.status, 200);
      assert.ok(acceptanceToken);
      const acceptanceResponse = await fetch(`${baseUrl}/seller/orders/${order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "confirm_stock", acceptanceToken }),
        redirect: "manual",
      });
      assert.equal(acceptanceResponse.status, 303);

      for (const intent of ["mark_preparing", "mark_ready", "request_dispatch"]) {
        const actionResponse = await fetch(`${baseUrl}/seller/orders/${order.orderNumber}`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            cookie,
          },
          body: new URLSearchParams({ csrfToken, intent }),
          redirect: "manual",
        });

        assert.equal(actionResponse.status, 303);
        assert.equal(actionResponse.headers.get("location"), `/seller/orders/${order.orderNumber}`);
      }

      const dispatchReviewResponse = await fetch(`${baseUrl}/seller/orders/${order.orderNumber}`, { headers: { cookie } });
      const dispatchReviewBody = await dispatchReviewResponse.text();
      const dispatchToken = dispatchReviewBody.match(/name="dispatchToken" value="([^"]+)"/)?.[1];
      assert.equal(dispatchReviewResponse.status, 200);
      assert.ok(dispatchToken);
      assert.match(dispatchReviewBody, /Review the delivery details before dispatching Phase Four Dress/);
      const dispatchResponse = await fetch(`${baseUrl}/seller/orders/${order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "confirm_dispatch", dispatchToken }),
        redirect: "manual",
      });
      assert.equal(dispatchResponse.status, 303);
      assert.equal(dispatchResponse.headers.get("location"), `/seller/orders/${order.orderNumber}`);

      const processedOrder = await getOrder(db, order.id);
      const shipment = await shipmentForOrder(db, order.id);
      assert.equal(processedOrder.status, "ready_for_dispatch");
      assert.ok(shipment);

      const payoutResponse = await fetch(`${baseUrl}/seller/payouts`, { headers: { cookie } });
      const payoutBody = await payoutResponse.text();

      assert.equal(payoutResponse.status, 200);
      assert.match(payoutBody, /Payout ledger/);
      assert.match(payoutBody, new RegExp(order.orderNumber));
      assert.match(payoutBody, /Payment is confirmed; payout remains held until the order is completed/);

      const customersResponse = await fetch(`${baseUrl}/seller/customers`, { headers: { cookie } });
      const customersBody = await customersResponse.text();

      assert.equal(customersResponse.status, 200);
      assert.match(customersBody, /Customers/);
      assert.match(customersBody, new RegExp(order.orderNumber));

      const followUpReview = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({ intent: "review_follow_up", buyerId: order.buyerId, csrfToken, template: "thank_you" }),
      });
      const followUpReviewBody = await followUpReview.text();
      const followUpToken = followUpReviewBody.match(/name="followUpToken" value="([^"]+)"/)?.[1];
      assert.equal(followUpReview.status, 200);
      assert.ok(followUpToken);
      assert.match(followUpReviewBody, /Review the recipient and message before sending/);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE aggregate_type = 'seller_customer'"))?.count, 0);

      const followUpResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({ intent: "confirm_follow_up", buyerId: order.buyerId, csrfToken, template: "thank_you", followUpToken }),
        redirect: "manual",
      });
      const outbound = await db.queryOne<{ provider: string; status: string; canonical_payload_json: string }>(
        "SELECT provider, status, canonical_payload_json FROM outbox_commands WHERE command_type = 'whatsapp_send' AND aggregate_type = 'seller_customer' ORDER BY created_at DESC, id DESC LIMIT 1",
      );

      assert.equal(followUpResponse.status, 303);
      assert.equal(followUpResponse.headers.get("location"), "/seller/customers");
      assert.equal(outbound?.provider, "mock");
      assert.equal(outbound?.status, "pending");
      assert.match(outbound?.canonical_payload_json ?? "", /thank you for shopping with Phase Four Store/i);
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
  AUTH_SESSION_SECRET: "phase4-session-secret",
};

async function createSellerFixture(db: AppDatabase) {
  const owner = await createUser(db, {
    phoneNumber: "+2348094440001",
    roles: ["merchant_owner"],
    name: "Phase Seller",
  });
  const pickupAddress = await createAddress(db, {
    userId: owner.id,
    recipientName: "Phase Four Store",
    phoneNumber: owner.phoneNumber,
    line1: "12 Seller Market Road",
    city: "Ikeja",
    state: "Lagos",
  });
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id,
    businessName: "Phase Four Store",
    category: "fashion",
    whatsappNumber: owner.phoneNumber,
    pickupAddressId: pickupAddress.id,
    verificationStatus: "verified",
    kycLevel: "basic",
    status: "active",
  });
  const store = await createStore(db, {
    merchantId: merchant.id,
    name: "Phase Four Store",
    slug: `phase-four-store-${merchant.id.slice(0, 8)}`,
    description: "Fashion picks with confirmed stock and WhatsApp support.",
    status: "active",
  });

  return {
    sellerPhone: owner.phoneNumber,
    storeSlug: store.slug,
  };
}

async function sellerCookieFor(db: AppDatabase, baseUrl: string, phoneNumber: string): Promise<string> {
  const claimResponse = await fetch(`${baseUrl}/seller/claim`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ phoneNumber }),
  });
  assert.equal(claimResponse.status, 202);

  const outbound = await db.queryOne<{ raw_payload: string }>("SELECT raw_payload FROM message_events WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1");
  const token = outbound ? JSON.stringify(JSON.parse(outbound.raw_payload)).match(/token=([^"\\]+)/)?.[1] : undefined;
  assert.ok(token);

  const verifyResponse = await fetch(`${baseUrl}/seller/verify?token=${token}`, { redirect: "manual" });
  const cookie = verifyResponse.headers.get("set-cookie");

  assert.equal(verifyResponse.status, 303);
  assert.ok(cookie);

  return cookie.split(";")[0] ?? "";
}

async function latestOrder(db: AppDatabase) {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM orders ORDER BY created_at DESC, id DESC LIMIT 1");
  assert.ok(row);
  return await getOrder(db, row.id);
}

async function withPhase4Db(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-phase4-e2e-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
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

async function csrfTokenForPath(baseUrl: string, path: string, cookie: string): Promise<string> {
  const response = await fetch(`${baseUrl}${path}`, { headers: { cookie } });
  const body = await response.text();
  assert.equal(response.status, 200);
  return extractCsrfToken(body);
}

function extractCsrfToken(html: string): string {
  const token = html.match(/name="csrfToken" value="([^"]+)"/)?.[1];
  assert.ok(token);
  return token;
}
