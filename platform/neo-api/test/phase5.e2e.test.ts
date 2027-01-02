import "./support/block-network";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, getPublicProductPage, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser, getMerchant } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import { latestReturnCaseForOrder } from "../src/commerce/disputes";
import type { RuntimeEnv } from "../src/shared/env";
import { getOrder, transitionOrderStatus } from "../src/commerce/orders";
import { paymentForOrder, processPaymentWebhook } from "../src/shared/payments";
import { payoutLedgerForMerchant } from "../src/commerce/payouts";
import { createShipment, processTrackingWebhook } from "../src/shared/shipments";
import { submitCheckout } from "../src/entry/web";

test("Phase 5 operations flow verifies, reconciles, resolves disputes, and gates payouts", async () => {
  await withPhase5Db(async (db) => {
    const merchant = await createMerchantFixture(db, {
      businessName: "Phase Five Fabrics",
      phoneNumber: "+2348055550001",
      slugPrefix: "phase-five-fabrics",
      verificationStatus: "pending",
    });
    const riskyMerchant = await createMerchantFixture(db, {
      businessName: "Risk Review Gadgets",
      phoneNumber: "+2348055550002",
      slugPrefix: "risk-review-gadgets",
      verificationStatus: "pending",
    });
    const admin = await createUser(db, {
      phoneNumber: "+2348077770500",
      roles: ["ops_admin"],
      name: "Phase Five Ops",
    });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const cookie = await adminCookieFor(db, baseUrl, admin.phoneNumber);

      const verificationPage = await fetch(`${baseUrl}/admin/verification`, { headers: { cookie } });
      const verificationBody = await verificationPage.text();
      const csrfToken = extractCsrfToken(verificationBody);
      assert.equal(verificationPage.status, 200);
      assert.match(verificationBody, /Phase Five Fabrics/);

      const verificationResponse = await reviewedFetch(`${baseUrl}/admin/verification`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          decision: "approve",
          merchantId: merchant.merchantId,
          note: "Phase 5 E2E verified merchant documents.",
        }),
        redirect: "manual",
      });
      assert.equal(verificationResponse.status, 303);
      assert.equal((await getMerchant(db, merchant.merchantId)).verificationStatus, "verified");

      const disputedCheckout = await createCheckout(db, merchant, "+2348095550001", "disputed");
      await processPaymentWebhook(db, {
        payload: {
          eventId: `phase5-failed-${disputedCheckout.payment.id}`,
          providerReference: disputedCheckout.payment.providerReference,
          status: "failed",
        },
      });

      const reconciliationPage = await fetch(`${baseUrl}/admin/reconciliation`, { headers: { cookie } });
      assert.equal(reconciliationPage.status, 200);
      assert.match(await reconciliationPage.text(), new RegExp(disputedCheckout.payment.neoReference));

      const reconciliationResponse = await reviewedFetch(`${baseUrl}/admin/reconciliation`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          decision: "confirm",
          paymentId: disputedCheckout.payment.id,
          reason: "Provider dashboard confirms the late settlement.",
        }),
        redirect: "manual",
      });
      assert.equal(reconciliationResponse.status, 303);
      assert.equal((await paymentForOrder(db, disputedCheckout.order.id))?.status, "confirmed");
      assert.equal((await getOrder(db, disputedCheckout.order.id)).status, "paid");

      const buyerCookie = await buyerOrderCookieFor(db, baseUrl, disputedCheckout.order.orderNumber, "+2348095550001");
      const disputeResponse = await fetch(`${baseUrl}/orders/${disputedCheckout.order.orderNumber}/dispute`, {
        method: "POST",
        headers: { cookie: buyerCookie },
        body: disputeEvidenceForm({
          issueType: "wrong_item",
          buyerPhoneNumber: "+2348095550001",
          buyerClaim: "The fabric colour is different from the product page.",
        }),
      });
      assert.equal(disputeResponse.status, 201);

      const returnCase = await latestReturnCaseForOrder(db, disputedCheckout.order.id);
      assert.ok(returnCase);

      const disputePage = await fetch(`${baseUrl}/admin/disputes`, { headers: { cookie } });
      assert.equal(disputePage.status, 200);
      assert.match(await disputePage.text(), /Evidence 1/);

      const disputeDecisionResponse = await reviewedFetch(`${baseUrl}/admin/disputes`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          merchantResponse: "Merchant confirmed the wrong colour was packed.",
          resolution: "Approve replacement and keep the payout held until ops closes the case.",
          returnCaseId: returnCase.id,
          status: "approved",
        }),
        redirect: "manual",
      });
      assert.equal(disputeDecisionResponse.status, 303);
      assert.equal((await latestReturnCaseForOrder(db, disputedCheckout.order.id))?.status, "approved");

      const normalCheckout = await createConfirmedCheckout(db, merchant, "+2348095550003", "normal");
      await deliverOrder(db, normalCheckout.order.id, merchant.pickupAddressId, normalCheckout.deliveryAddressId);

      const riskyCheckout = await createConfirmedCheckout(db, riskyMerchant, "+2348095550004", "risk");
      await deliverOrder(db, riskyCheckout.order.id, riskyMerchant.pickupAddressId, riskyCheckout.deliveryAddressId);

      const merchantLedger = await payoutLedgerForMerchant(db, merchant.merchantId);
      const disputedPayout = merchantLedger.items.find((item) => item.order.id === disputedCheckout.order.id)?.payout;
      const normalPayout = merchantLedger.items.find((item) => item.order.id === normalCheckout.order.id)?.payout;
      const riskPayout = (await payoutLedgerForMerchant(db, riskyMerchant.merchantId)).items.find((item) => item.order.id === riskyCheckout.order.id)?.payout;

      assert.equal(disputedPayout?.status, "held");
      assert.match(disputedPayout?.reason ?? "", /dispute or refund review/);
      assert.equal(normalPayout?.status, "eligible");
      assert.equal(riskPayout?.status, "held");
      assert.match(riskPayout?.reason ?? "", /Merchant verification is pending/);

      const riskPage = await fetch(`${baseUrl}/admin/risk`, { headers: { cookie } });
      const riskBody = await riskPage.text();
      assert.equal(riskPage.status, 200);
      assert.match(riskBody, /Risk Review Gadgets/);
      assert.match(riskBody, /Payouts held/);

      assert.equal((await auditLogsForEntity(db, "merchant", merchant.merchantId)).at(-1)?.action, "merchant.verification_status_changed");
      assert.equal((await auditLogsForEntity(db, "payment", disputedCheckout.payment.id)).at(-1)?.action, "payment.reconciled_by_admin");
      assert.equal((await auditLogsForEntity(db, "return_case", returnCase.id)).at(-1)?.action, "return_case.status_changed");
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
  AUTH_SESSION_SECRET: "phase5-session-secret",
};

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

function disputeEvidenceForm(input: { buyerClaim: string; buyerPhoneNumber: string; issueType: string }): FormData {
  const form = new FormData();
  form.set("buyerPhoneNumber", input.buyerPhoneNumber);
  form.set("issueType", input.issueType);
  form.set("buyerClaim", input.buyerClaim);
  form.set("evidenceFile", new Blob([PNG_BYTES], { type: "image/png" }), "phase5-wrong-colour.png");
  return form;
}

async function createMerchantFixture(
  db: AppDatabase,
  input: {
    businessName: string;
    phoneNumber: string;
    slugPrefix: string;
    verificationStatus: "pending" | "verified";
  },
) {
  const owner = await createUser(db, {
    phoneNumber: input.phoneNumber,
    roles: ["merchant_owner"],
    name: `${input.businessName} Owner`,
  });
  const pickupAddress = await createAddress(db, {
    userId: owner.id,
    recipientName: input.businessName,
    phoneNumber: owner.phoneNumber,
    line1: "12 Market Road",
    city: "Ikeja",
    state: "Lagos",
  });
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id,
    businessName: input.businessName,
    category: "fashion",
    whatsappNumber: owner.phoneNumber,
    pickupAddressId: pickupAddress.id,
    verificationStatus: input.verificationStatus,
    kycLevel: "basic",
    status: "active",
  });
  const store = await createStore(db, {
    merchantId: merchant.id,
    name: input.businessName,
    slug: `${input.slugPrefix}-${merchant.id.slice(0, 8)}`,
    description: `${input.businessName} sells through Neo with ops-backed payments.`,
    status: "active",
  });
  const product = await createProduct(db, {
    storeId: store.id,
    title: `${input.businessName} Wrapper`,
    description: "Phase 5 E2E product with confirmed stock.",
    category: "fashion",
    images: ["https://cdn.example/phase5-product.jpg"],
    basePrice: 24_000_00,
  });
  await createProductVariant(db, {
    productId: product.id,
    sku: `PH5-${product.id.slice(0, 8)}`,
    name: "Default",
    price: 24_000_00,
    initialStock: 8,
  });
  await publishProduct(db, product.id);

  return {
    merchantId: merchant.id,
    pickupAddressId: pickupAddress.id,
    productId: product.id,
    storeSlug: store.slug,
  };
}

async function createCheckout(db: AppDatabase, fixture: Awaited<ReturnType<typeof createMerchantFixture>>, phoneNumber: string, suffix: string) {
  const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
  assert.ok(productPage);
  return await submitCheckout(db, productPage, {
    buyerName: `Phase Buyer ${suffix}`,
    phoneNumber,
    line1: `${suffix} Buyer Street`,
    city: "Yaba",
    state: "Lagos",
    paymentMethod: "bank_transfer",
  });
}

async function createConfirmedCheckout(db: AppDatabase, fixture: Awaited<ReturnType<typeof createMerchantFixture>>, phoneNumber: string, suffix: string) {
  const checkout = await createCheckout(db, fixture, phoneNumber, suffix);
  await processPaymentWebhook(db, {
    payload: {
      eventId: `phase5-confirmed-${suffix}-${checkout.payment.id}`,
      providerReference: checkout.payment.providerReference,
      status: "confirmed",
      confirmedAt: "2026-07-05T10:00:00.000Z",
    },
  });
  return checkout;
}

async function deliverOrder(db: AppDatabase, orderId: string, pickupAddressId: string, deliveryAddressId: string): Promise<void> {
  const shipment = await createShipment(db, {
    orderId,
    pickupAddressId,
    deliveryAddressId,
    actor: { actorType: "admin", actorId: "phase5-e2e" },
  });

  await processTrackingWebhook(db, {
    payload: {
      eventId: `phase5-delivered-${orderId}`,
      trackingNumber: shipment.trackingNumber,
      status: "delivered",
      description: "Delivered to buyer",
    },
  });
  await transitionOrderStatus(db, orderId, "completed", { actorType: "system", actorId: "phase5-e2e" });
}

async function adminCookieFor(db: AppDatabase, baseUrl: string, phoneNumber: string): Promise<string> {
  const claimResponse = await fetch(`${baseUrl}/admin/claim`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ phoneNumber }),
  });
  assert.equal(claimResponse.status, 202);

  const outbound = await db.queryOne<{ raw_payload: string }>("SELECT raw_payload FROM message_events WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1");
  const token = outbound ? JSON.stringify(JSON.parse(outbound.raw_payload)).match(/token=([^"\\]+)/)?.[1] : undefined;
  assert.ok(token);

  const verifyResponse = await fetch(`${baseUrl}/admin/verify?token=${token}`, { redirect: "manual" });
  const cookie = verifyResponse.headers.get("set-cookie");

  assert.equal(verifyResponse.status, 303);
  assert.ok(cookie);

  return cookie.split(";")[0] ?? "";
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

async function withPhase5Db(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-phase5-e2e-"));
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

function extractCsrfToken(html: string): string {
  const token = html.match(/name="csrfToken" value="([^"]+)"/)?.[1];
  assert.ok(token);
  return token;
}

/** Posts a consequential admin action, then confirms the review page it answers with. */
async function reviewedFetch(url: string, init: RequestInit & { body: URLSearchParams }): Promise<Response> {
  const first = await fetch(url, init);
  if (first.status !== 200) return first;
  const confirmation = /name="confirmation" value="([^"]+)"/.exec(await first.text())?.[1];
  assert.ok(confirmation, "the action is reviewed first");
  return await fetch(url, { ...init, body: new URLSearchParams([...init.body, ["confirmation", confirmation]]) });
}
