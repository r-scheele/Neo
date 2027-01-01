import "./support/block-network";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createProduct, createProductVariant, getProduct, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import { createOrderFromVariant, getOrder } from "../src/commerce/orders";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { webResponseForRequest } from "../src/entry/web";

test("production dashboard verify responses set Secure session cookies", async () => {
  await withSecurityDb(async (db) => {
    const seller = await createSellerFixture(db);
    const sellerChallenge = await createSellerAuthChallenge(db, seller.phoneNumber);
    const sellerResponse = await webResponseForRequest(db, productionEnv, "GET", `/seller/verify?token=${encodeURIComponent(sellerChallenge.token)}`);
    const admin = await createUser(db, {
      phoneNumber: "+2348099990000",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const adminChallenge = await createAdminAuthChallenge(db, admin.phoneNumber);
    const adminResponse = await webResponseForRequest(db, productionEnv, "GET", `/admin/verify?token=${encodeURIComponent(adminChallenge.token)}`);

    assert.equal(sellerResponse?.status, 303);
    assert.match(sellerResponse?.headers?.["Set-Cookie"] ?? "", /; Secure/);
    assert.equal(adminResponse?.status, 303);
    assert.match(adminResponse?.headers?.["Set-Cookie"] ?? "", /; Secure/);
  });
});

test("HTTP POST bodies are capped before form or webhook parsing", async () => {
  await withSecurityDb(async (db) => {
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/seller/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `phoneNumber=${"1".repeat(6_000_001)}`,
      });
      const body = await response.text();

      assert.equal(response.status, 413);
      assert.match(body, /Request body too large/);
    } finally {
      await close(server);
    }
  });
});

test("rate limits auth and webhook boundaries", async () => {
  await withSecurityDb(async (db) => {
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);

      for (let index = 0; index < 10; index += 1) {
        const response = await fetch(`${baseUrl}/seller/claim`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "phoneNumber=%2B2348000000000",
        });
        assert.equal(response.status, 202);
      }

      const authLimit = await fetch(`${baseUrl}/seller/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "phoneNumber=%2B2348000000000",
      });

      for (let index = 0; index < 120; index += 1) {
        const response = await fetch(`${baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=test`);
        assert.equal(response.status, 403);
      }

      const webhookLimit = await fetch(`${baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=test`);

      assert.equal(authLimit.status, 429);
      assertRetryAfterWithinWindow(authLimit, 60);
      assert.equal(webhookLimit.status, 429);
      assertRetryAfterWithinWindow(webhookLimit, 60);
    } finally {
      await close(server);
    }
  });
});

function assertRetryAfterWithinWindow(response: Response, maximumSeconds: number): void {
  const retryAfter = Number(response.headers.get("retry-after"));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= maximumSeconds);
}

test("support admins cannot access ops-only admin pages", async () => {
  await withSecurityDb(async (db) => {
    const support = await createUser(db, {
      phoneNumber: "+2348099990001",
      roles: ["support_admin"],
      name: "Support Admin",
    });
    const challenge = await createAdminAuthChallenge(db, support.phoneNumber);
    const session = await verifyAdminAuthChallenge(db, challenge.token);
    const cookie = adminSessionCookie(session, requiredSecret(testEnv.AUTH_SESSION_SECRET));

    const verification = await webResponseForRequest(db, testEnv, "GET", "/admin/verification", undefined, { cookie });
    const reconciliation = await webResponseForRequest(db, testEnv, "GET", "/admin/reconciliation", undefined, { cookie });
    const risk = await webResponseForRequest(db, testEnv, "GET", "/admin/risk", undefined, { cookie });
    const privacy = await webResponseForRequest(db, testEnv, "GET", "/admin/privacy", undefined, { cookie });
    const disputes = await webResponseForRequest(db, testEnv, "GET", "/admin/disputes", undefined, { cookie });
    const supportQueue = await webResponseForRequest(db, testEnv, "GET", "/admin/support", undefined, { cookie });
    const payoutExecution = await webResponseForRequest(db, testEnv, "GET", "/admin/payout-execution", undefined, { cookie });

    assert.equal(verification?.status, 403);
    assert.equal(reconciliation?.status, 403);
    assert.equal(risk?.status, 403);
    assert.equal(privacy?.status, 403);
    assert.equal(disputes?.status, 200);
    assert.equal(supportQueue?.status, 200);
    assert.equal(payoutExecution?.status, 403);
  });
});

test("authenticated seller and admin POST actions require CSRF tokens", async () => {
  await withSecurityDb(async (db) => {
    const seller = await createSellerFixture(db);
    const sellerSession = await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, seller.phoneNumber)).token);
    const sellerCookie = sellerSessionCookie(sellerSession, requiredSecret(testEnv.AUTH_SESSION_SECRET));
    const blockedSeller = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/seller/catalogue",
      new URLSearchParams({ intent: "create_draft" }).toString(),
      { cookie: sellerCookie },
    );
    const sellerPage = await webResponseForRequest(db, testEnv, "GET", "/seller/catalogue", undefined, { cookie: sellerCookie });
    const csrfToken = extractCsrfToken(webBodyText(sellerPage?.body));
    const allowedSeller = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/seller/catalogue",
      new URLSearchParams({
        csrfToken,
        intent: "create_draft",
        imageUrl: "",
        title: "Lagos Glow Wig",
        category: "beauty",
        description: "Soft everyday wig",
        priceNaira: "18500",
        stock: "5",
        variantName: "Default",
        sku: "LGW-1",
      }).toString(),
      { cookie: sellerCookie },
    );

    const admin = await createUser(db, {
      phoneNumber: "+2348099990002",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const adminSession = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, admin.phoneNumber)).token);
    const adminCookie = adminSessionCookie(adminSession, requiredSecret(testEnv.AUTH_SESSION_SECRET));
    const blockedAdmin = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/admin/reconciliation",
      new URLSearchParams({ decision: "fail", paymentId: "missing", reason: "cross-site form" }).toString(),
      { cookie: adminCookie },
    );
    const blockedPrivacy = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/admin/privacy",
      new URLSearchParams({ requestId: "missing", status: "completed", notes: "cross-site form" }).toString(),
      { cookie: adminCookie },
    );

    assert.equal(blockedSeller?.status, 403);
    assert.match(webBodyText(blockedSeller?.body), /Security check failed/);
    assert.equal(allowedSeller?.status, 303);
    assert.equal(blockedAdmin?.status, 403);
    assert.match(webBodyText(blockedAdmin?.body), /Security check failed/);
    assert.equal(blockedPrivacy?.status, 403);
    assert.match(webBodyText(blockedPrivacy?.body), /Security check failed/);
  });
});

test("seller sessions cannot access another merchant's order, catalogue, or customers", async () => {
  await withSecurityDb(async (db) => {
    const first = await createSellerAccount(db, {
      businessName: "Ada Beauty Store",
      category: "beauty",
      phoneNumber: "+2348012345678",
    });
    const second = await createSellerAccount(db, {
      businessName: "Bola Gadgets",
      category: "electronics",
      phoneNumber: "+2348022223333",
    });
    const product = await createProduct(db, {
      storeId: first.store.id,
      title: "Lagos Glow Wig",
      category: "beauty",
      basePrice: 18_500_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: "LGW-SECURITY",
      name: "Default",
      price: 18_500_00,
      initialStock: 3,
    });
    await publishProduct(db, product.id);
    const buyer = await createUser(db, {
      phoneNumber: "+2348090001111",
      roles: ["buyer"],
      name: "Ada Buyer",
    });
    const order = await createOrderFromVariant(db, {
      actor: { actorType: "user", actorId: buyer.id },
      buyerId: buyer.id,
      merchantId: first.merchant.id,
      productVariantId: variant.id,
      quantity: 1,
      storeId: first.store.id,
    });
    const secondSession = await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, second.seller.phoneNumber)).token);
    const secondCookie = sellerSessionCookie(secondSession, requiredSecret(testEnv.AUTH_SESSION_SECRET));
    const sellerPage = await webResponseForRequest(db, testEnv, "GET", "/seller/catalogue", undefined, { cookie: secondCookie });
    const csrfToken = extractCsrfToken(webBodyText(sellerPage?.body));
    const messagesBefore = await messageCount(db);

    const orderGet = await webResponseForRequest(db, testEnv, "GET", `/seller/orders/${order.orderNumber}`, undefined, { cookie: secondCookie });
    const orderPost = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      `/seller/orders/${order.orderNumber}`,
      new URLSearchParams({ csrfToken, intent: "confirm_stock" }).toString(),
      { cookie: secondCookie },
    );
    const cataloguePost = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/seller/catalogue",
      new URLSearchParams({ csrfToken, intent: "hide", productId: product.id }).toString(),
      { cookie: secondCookie },
    );
    const customerPost = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/seller/customers",
      new URLSearchParams({ intent: "review_follow_up", buyerId: buyer.id, csrfToken, template: "thank_you" }).toString(),
      { cookie: secondCookie },
    );

    assert.equal(orderGet?.status, 404);
    assert.equal(orderPost?.status, 404);
    assert.equal(cataloguePost?.status, 400);
    assert.match(webBodyText(cataloguePost?.body), /Product not found for this seller store/);
    assert.equal(customerPost?.status, 400);
    assert.match(webBodyText(customerPost?.body), /Customer is not linked to this seller/);
    assert.equal((await getProduct(db, product.id)).status, "published");
    assert.equal((await getOrder(db, order.id)).status, "awaiting_payment");
    assert.equal(await messageCount(db), messagesBefore);
  });
});

test("buyer order pages require an order-scoped WhatsApp link", async () => {
  await withSecurityDb(async (db) => {
    const seller = await createSellerAccount(db, {
      businessName: "Ada Beauty Store",
      category: "beauty",
      phoneNumber: "+2348012345678",
    });
    const product = await createProduct(db, {
      storeId: seller.store.id,
      title: "Lagos Glow Wig",
      category: "beauty",
      basePrice: 18_500_00,
    });
    const variant = await createProductVariant(db, {
      productId: product.id,
      sku: "LGW-BUYER-AUTH",
      name: "Default",
      price: 18_500_00,
      initialStock: 2,
    });
    await publishProduct(db, product.id);
    const buyer = await createUser(db, {
      phoneNumber: "+2348090001111",
      roles: ["buyer"],
      name: "Ada Buyer",
    });
    const order = await createOrderFromVariant(db, {
      actor: { actorType: "user", actorId: buyer.id },
      buyerId: buyer.id,
      merchantId: seller.merchant.id,
      productVariantId: variant.id,
      quantity: 1,
      storeId: seller.store.id,
    });
    const beforeMessages = await messageCount(db);

    const locked = await webResponseForRequest(db, testEnv, "GET", `/orders/${order.orderNumber}`);
    const blockedDispute = await webResponseForRequest(db, testEnv, "POST", `/orders/${order.orderNumber}/dispute`, new URLSearchParams({}).toString());
    const wrongPhone = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      `/orders/${order.orderNumber}`,
      new URLSearchParams({ phoneNumber: "+2348000000000" }).toString(),
    );
    assert.equal(wrongPhone?.status, 202);
    assert.equal(await messageCount(db), beforeMessages);

    const claim = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      `/orders/${order.orderNumber}`,
      new URLSearchParams({ phoneNumber: buyer.phoneNumber }).toString(),
    );
    const outbound = await db.queryOne<{ raw_payload: string }>("SELECT raw_payload FROM message_events WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1");
    const token = outbound ? JSON.stringify(JSON.parse(outbound.raw_payload)).match(/token=([^"\\]+)/)?.[1] : undefined;
    assert.ok(token);
    const verified = await webResponseForRequest(db, testEnv, "GET", `/orders/${order.orderNumber}/verify?token=${token}`);
    const cookie = verified?.headers?.["Set-Cookie"]?.split(";")[0];
    assert.ok(cookie);
    const unlocked = await webResponseForRequest(db, testEnv, "GET", `/orders/${order.orderNumber}`, undefined, { cookie });

    assert.equal(locked?.status, 200);
    assert.match(webBodyText(locked?.body), /Secure order access/);
    assert.doesNotMatch(webBodyText(locked?.body), /Order tracking/);
    assert.equal(blockedDispute?.status, 403);
    assert.equal(await messageCount(db), beforeMessages + 1);
    assert.equal(claim?.status, 202);
    assert.equal(verified?.status, 303);
    assert.equal(verified?.headers?.Location, `/orders/${order.orderNumber}`);
    assert.equal(unlocked?.status, 200);
    assert.match(webBodyText(unlocked?.body), /Order tracking/);
    assert.match(webBodyText(unlocked?.body), new RegExp(order.orderNumber));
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
  AUTH_SESSION_SECRET: "security-session-secret",
};

const productionEnv: RuntimeEnv = {
  ...testEnv,
  APP_ENV: "production",
  APP_URL: "https://neo.example",
  MINIO_ACCESS_KEY: "minio-access",
  MINIO_BUCKET: "neo-private-uploads",
  MINIO_ENDPOINT: "https://minio.example",
  MINIO_SECRET_KEY: "minio-secret",
  MOCK_UPLOAD_PROVIDER: false,
};

async function withSecurityDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-security-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function createSellerFixture(db: AppDatabase) {
  return (await createSellerAccount(db, {
    businessName: "Ada Beauty Store",
    category: "beauty",
    phoneNumber: "+2348012345678",
  })).seller;
}

async function createSellerAccount(
  db: AppDatabase,
  input: {
    businessName: string;
    category: string;
    phoneNumber: string;
  },
) {
  const seller = await createUser(db, {
    phoneNumber: input.phoneNumber,
    roles: ["merchant_owner"],
    name: input.businessName,
  });
  const pickupAddress = await createAddress(db, {
    userId: seller.id,
    recipientName: input.businessName,
    phoneNumber: seller.phoneNumber,
    line1: "12 Market Road",
    city: "Ikeja",
    state: "Lagos",
  });
  const merchant = await createMerchant(db, {
    ownerUserId: seller.id,
    businessName: input.businessName,
    category: input.category,
    whatsappNumber: seller.phoneNumber,
    pickupAddressId: pickupAddress.id,
    verificationStatus: "verified",
    kycLevel: "basic",
    status: "active",
  });
  const store = await createStore(db, {
    merchantId: merchant.id,
    name: input.businessName,
    slug: `${input.businessName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${merchant.id.slice(0, 8)}`,
    status: "active",
  });

  return { seller, merchant, store };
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

function requiredSecret(secret: string | undefined): string {
  assert.ok(secret);
  return secret;
}

function extractCsrfToken(html: string): string {
  const token = html.match(/name="csrfToken" value="([^"]+)"/)?.[1];
  assert.ok(token);
  return token;
}

function webBodyText(body: string | Buffer | undefined): string {
  return Buffer.isBuffer(body) ? body.toString("utf8") : body ?? "";
}

async function messageCount(db: AppDatabase): Promise<number> {
  return (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count ?? 0;
}
