import { mkdtempSync, rmSync } from "node:fs";
import { createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/audit";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/admin-auth";
import { createProduct, createProductVariant, getProductVariant, getPublicProductPage, getPublicStorefront, hideProduct, publishProduct } from "../src/catalog";
import {
  createAddress,
  createMerchant,
  createStore,
  createUser,
  findUserByPhoneNumber,
  getMerchant,
  getUser,
  merchantForOwner,
  updateMerchantVerificationStatus,
} from "../src/commerce";
import { createAffiliateCampaign, createAffiliateLink, attributionEventsForOrder } from "../src/affiliates";
import { createCreatorProfile } from "../src/creators";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/db";
import { createAppServer } from "../src/dev-server";
import { canTransitionReturnCaseStatus, resolveReturnCase } from "../src/disputes";
import type { RuntimeEnv } from "../src/env";
import { reconcileFinancialPeriod } from "../src/finance/reconciliation";
import { latestPaymentReceiptForPayment, mockPaymentProvider, paymentForOrder, processPaymentWebhook, submitPaymentReceipt, type PaymentProvider } from "../src/payments";
import { createMockPayoutProvider } from "../src/payout-provider";
import { refreshPayoutVerification, reviewPayoutVerification, startPayoutVerification } from "../src/payout-verification";
import { riskFlagsForMerchantContext } from "../src/risk";
import { createPrivacyDeletionRequest, privacyDeletionRequestForPhone } from "../src/privacy";
import { createOrderReview, reviewForOrder } from "../src/reviews";
import { createMetaWhatsAppProvider, mockWhatsAppProvider, type WhatsAppProvider } from "../src/whatsapp";
import { createShipment, processTrackingWebhook, shipmentForOrder, type LogisticsProvider } from "../src/shipments";
import { getSupportCase, openSupportCase } from "../src/support";
import {
  getOrderDisputePage,
  getSellerOrderDetailPage,
  getSellerOrdersPage,
  getSellerPayoutsPage,
  getSellerCustomersPage,
  getOrderTrackingPage,
  getSellerCataloguePage,
  getSellerDashboardPage,
  renderCheckoutPage,
  renderDisputeIntakePage,
  renderOrderTrackingPage,
  renderProductDetailPage,
  renderReturnCaseStatusPage,
  renderDataDeletionPage,
  renderDocumentationHomePage,
  renderPrivacyPolicyPage,
  renderTermsPage,
  renderSellerCataloguePage,
  renderSellerDashboardPage,
  renderSellerOrderDetailPage,
  renderSellerOrdersPage,
  renderSellerPayoutsPage,
  renderSellerCustomersPage,
  renderStoreCataloguePage,
  submitSellerOrderAction,
  submitSellerCatalogueAction,
  submitCheckout,
  submitOrderDispute,
  webResponseForRequest,
} from "../src/web";
import { getOrder, requestOrderRefundByBuyer, transitionOrderStatus } from "../src/orders";
import { createPrivateUploadPath } from "./helpers/private-upload";

test("routes public, app, API, and docs home pages by configured host", async () => {
  await withWebDbAsync(async (db) => {
    const env: RuntimeEnv = {
      ...testEnv,
      PUBLIC_SITE_URL: "https://shopwithneo.com",
      APP_URL: "https://app.shopwithneo.com",
      API_URL: "https://api.shopwithneo.com",
      DOCS_URL: "https://docs.shopwithneo.com",
    };
    const server = createAppServer({ db, env });

    try {
      const baseUrl = await listen(server);
      const publicResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "shopwithneo.com" } });
      const appResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "app.shopwithneo.com" }, redirect: "manual" });
      const apiResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "api.shopwithneo.com" } });
      const docsResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "docs.shopwithneo.com" } });
      const docsArchitectureResponse = await fetch(`${baseUrl}/system-architecture`, { headers: { "x-forwarded-host": "docs.shopwithneo.com" } });
      const docsApiReferenceResponse = await fetch(`${baseUrl}/api-reference`, { headers: { "x-forwarded-host": "docs.shopwithneo.com" } });
      const docsOpenApiResponse = await fetch(`${baseUrl}/openapi.json`, { headers: { "x-forwarded-host": "docs.shopwithneo.com" } });
      const docsSwaggerAssetResponse = await fetch(`${baseUrl}/assets/swagger-ui/swagger-ui.css`, { headers: { "x-forwarded-host": "docs.shopwithneo.com" } });
      const docsLogoResponse = await fetch(`${baseUrl}/assets/neo-logo.svg`, { headers: { "x-forwarded-host": "docs.shopwithneo.com" } });

      assert.equal(publicResponse.status, 200);
      assert.match(await publicResponse.text(), /Send Neo one message/);
      assert.equal(appResponse.status, 302);
      assert.equal(appResponse.headers.get("location"), "https://shopwithneo.com");
      assert.equal(apiResponse.status, 200);
      assert.deepEqual(await apiResponse.json(), {
        name: "Neo API",
        status: "ok",
        health: "https://api.shopwithneo.com/health",
        ready: "https://api.shopwithneo.com/ready",
        docs: "https://docs.shopwithneo.com",
      });
      assert.equal(docsResponse.status, 200);
      assert.match(await docsResponse.text(), /Understand the system/);
      assert.equal(docsArchitectureResponse.status, 200);
      assert.match(await docsArchitectureResponse.text(), /System architecture/);
      assert.equal(docsApiReferenceResponse.status, 200);
      assert.match(await docsApiReferenceResponse.text(), /id="swagger-ui"/);
      assert.match(docsOpenApiResponse.headers.get("content-type") ?? "", /application\/json/);
      const openApi = await docsOpenApiResponse.json() as { openapi: string; servers: Array<{ url: string }> };
      assert.equal(openApi.openapi, "3.1.0");
      assert.equal(openApi.servers[0]?.url, "https://api.shopwithneo.com");
      assert.match(docsSwaggerAssetResponse.headers.get("content-type") ?? "", /text\/css/);
      assert.equal(docsLogoResponse.status, 200);
      assert.match(docsLogoResponse.headers.get("content-type") ?? "", /image\/svg\+xml/);
    } finally {
      await close(server);
    }
  });
});

test("routes canonical production subdomains when deployment origins still equal the public root", async () => {
  await withWebDbAsync(async (db) => {
    const env: RuntimeEnv = {
      ...testEnv,
      APP_ENV: "production",
      PUBLIC_SITE_URL: "https://shopwithneo.com",
      APP_URL: "https://shopwithneo.com",
      API_URL: "https://shopwithneo.com",
      DOCS_URL: "https://shopwithneo.com",
    };
    const server = createAppServer({ db, env });

    try {
      const baseUrl = await listen(server);
      const appResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "app.shopwithneo.com" }, redirect: "manual" });
      const apiResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "api.shopwithneo.com" } });
      const docsResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "docs.shopwithneo.com" } });

      assert.equal(appResponse.status, 302);
      assert.equal(appResponse.headers.get("location"), "https://shopwithneo.com");
      assert.deepEqual(await apiResponse.json(), {
        name: "Neo API",
        status: "ok",
        health: "https://api.shopwithneo.com/health",
        ready: "https://api.shopwithneo.com/ready",
        docs: "https://docs.shopwithneo.com",
      });
      assert.match(await docsResponse.text(), /Understand the system/);
    } finally {
      await close(server);
    }
  });
});

test("public legal pages describe privacy, terms, and deletion without exposing card data", async () => {
  await withWebDbAsync(async (db) => {
    const privacy = await webResponseForRequest(db, testEnv, "GET", "/privacy");
    const terms = await webResponseForRequest(db, testEnv, "GET", "/terms");
    const deletion = await webResponseForRequest(db, testEnv, "GET", "/data-deletion");
    const logo = await webResponseForRequest(db, testEnv, "GET", "/assets/neo-logo.svg");

    assert.equal(privacy?.status, 200);
    assert.match(String(privacy?.body), /Neo Privacy Policy/);
    assert.match(String(privacy?.body), /OpenAI for constrained conversation planning/);
    assert.match(String(privacy?.body), /does not collect or store raw card details/);
    assert.equal(terms?.status, 200);
    assert.match(String(terms?.body), /Neo Terms of Service/);
    assert.equal(deletion?.status, 200);
    assert.match(String(deletion?.body), /Delete my Neo data/);
    assert.match(String(deletion?.body), /within 30 days/);
    assert.equal(logo?.status, 200);
    assert.equal(logo?.contentType, "image/svg+xml");
    assert.ok(Buffer.isBuffer(logo?.body));
    assert.ok((logo?.body.length ?? 0) > 500);
  });

  for (const page of [renderPrivacyPolicyPage(), renderTermsPage(), renderDataDeletionPage()]) {
    assert.match(page, /src="\/assets\/neo-logo\.svg"/);
    assert.match(page, /rel="icon"/);
    assert.match(page, /href="\/privacy"/);
    assert.match(page, /href="\/terms"/);
    assert.match(page, /href="\/data-deletion"/);
  }

  assert.match(renderDocumentationHomePage({
    ...testEnv,
    PUBLIC_SITE_URL: "https://shopwithneo.com",
    APP_URL: "https://app.shopwithneo.com",
    API_URL: "https://api.shopwithneo.com",
    DOCS_URL: "https://docs.shopwithneo.com",
  }), /https:\/\/api\.shopwithneo\.com\/ready/);
});

test("root explains Neo with only the essential native WhatsApp proofs and legal links", async () => {
  await withWebDbAsync(async (db) => {
    const landing = await webResponseForRequest(db, testEnv, "GET", "/");
    assert.equal(landing?.status, 200);
    const landingHtml = String(landing?.body);
    assert.match(landingHtml, /Neo \| Buy and sell on WhatsApp/);
    assert.match(landingHtml, /<meta name="facebook-domain-verification" content="mi9is5bze0zgayciwp798bgx633nmb">/);
    assert.match(landingHtml, /© 2026 NEO COMMERCE LABS LIMITED/);
    assert.match(landingHtml, /Just message Neo\./);
    assert.match(landingHtml, /Buy what you need\. Sell what you have\. All inside WhatsApp\./);
    assert.doesNotMatch(landingHtml, /[—–]/);
    assert.doesNotMatch(landingHtml, /class="eyebrow"|AI commerce on WhatsApp/);
    assert.match(landingHtml, /Buyers do not sign up\. Sellers start by sending one product\./);
    assert.match(landingHtml, /Ask to buy\. Send to sell\./);
    assert.match(landingHtml, /Send its photo, price and quantity\. Neo creates the shop and drafts the listing\./);
    assert.match(landingHtml, /No new app to learn\./);
    assert.match(landingHtml, /https:\/\/wa\.me\/2347041074812/);
    assert.match(String(landing?.body), /href="\/privacy"/);
    assert.match(String(landing?.body), /href="\/terms"/);
    assert.match(String(landing?.body), /href="\/data-deletion"/);

    for (const path of [
      "/assets/neo-logo.png",
      "/assets/neo-logo-mark.png",
      "/assets/neo-logo.svg",
      "/assets/landing/buyer-entry.jpg",
      "/assets/landing/buyer-entry.png",
      "/assets/landing/seller-entry.jpg",
      "/assets/landing/seller-entry.png",
    ]) {
      const asset = await webResponseForRequest(db, testEnv, "GET", path);
      assert.equal(asset?.status, 200, path);
      assert.ok(Buffer.isBuffer(asset?.body), path);
      assert.ok((asset?.body.length ?? 0) > (path.endsWith(".svg") ? 500 : 1_000), path);
    }

    const optimizedBuyerEntry = await webResponseForRequest(db, testEnv, "GET", "/assets/landing/buyer-entry.jpg");
    assert.equal(optimizedBuyerEntry?.contentType, "image/jpeg");
    assert.match(landingHtml, /loading="lazy" decoding="async"/);
    assert.match(landingHtml, /buyer-entry\.jpg/);
    assert.match(landingHtml, /seller-entry\.jpg/);
    assert.match(landingHtml, /I%20want%20to%20buy/);
    assert.match(landingHtml, /I%20want%20to%20sell%20a%20product/);
    assert.equal(landingHtml.match(/<picture>/g)?.length, 2);
    assert.doesNotMatch(landingHtml, /hero-whatsapp-start/);
    assert.doesNotMatch(landingHtml, /buyer-native-catalog/);
    assert.doesNotMatch(landingHtml, /seller-native-publish/);
    assert.doesNotMatch(landingHtml, /buyer-native-group-deal/);
    assert.doesNotMatch(landingHtml, /buyer-native-tracking-review/);
    assert.doesNotMatch(landingHtml, /seller-native-order/);
    assert.doesNotMatch(landingHtml, /action="\/waitlist"/);
    assert.doesNotMatch(landingHtml, /buyer-school-bundle/);
    assert.doesNotMatch(landingHtml, /buyer-group-buy-groceries/);
    assert.doesNotMatch(landingHtml, /buyer-compare-power-banks/);
  });
});

test("generated seed catalogue images are served as immutable WebP assets", async () => {
  await withWebDbAsync(async (db) => {
    const asset = await webResponseForRequest(db, testEnv, "GET", "/assets/seed/catalogue/category-01/product-01.webp");
    const unsupported = await webResponseForRequest(db, testEnv, "GET", "/assets/seed/catalogue/category-01/product-01.png");

    assert.equal(asset?.status, 200);
    assert.equal(asset?.contentType, "image/webp");
    assert.ok(Buffer.isBuffer(asset?.body));
    assert.ok((asset?.body.length ?? 0) > 10_000);
    assert.equal(asset?.headers?.["Cache-Control"], "public, max-age=31536000, immutable");
    assert.equal(unsupported, undefined);
  });
});

test("public storefront data only includes published in-stock products", async () => {
  await withWebDb(async (db) => {
    const fixture = await createStoreFixture(db);
    const storefront = await getPublicStorefront(db, fixture.storeSlug);

    assert.ok(storefront);
    assert.equal(storefront.store.name, "Ada Beauty Store");
    assert.equal(storefront.merchant.verificationStatus, "verified");
    assert.deepEqual(
      storefront.products.map((result) => result.product.title),
      ["Lagos Glow Wig"],
    );
    assert.equal(await getPublicProductPage(db, fixture.storeSlug, fixture.hiddenProductId), undefined);
    assert.equal(await getPublicProductPage(db, fixture.storeSlug, fixture.soldOutProductId), undefined);
  });
});

test("store catalogue page renders trust signals and WhatsApp actions", async () => {
  await withWebDb(async (db) => {
    const fixture = await createStoreFixture(db);
    const storefront = await getPublicStorefront(db, fixture.storeSlug);
    assert.ok(storefront);

    const html = renderStoreCataloguePage(storefront);

    assert.match(html, /Ada Beauty Store/);
    assert.match(html, /Verified seller/);
    assert.match(html, /Lagos Glow Wig/);
    assert.match(html, /Continue in WhatsApp/);
    assert.match(html, /Order now/);
    assert.match(html, new RegExp(`/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`));
    assert.doesNotMatch(html, /Hidden Wig/);
  });
});

test("product detail page renders price, stock, delivery, returns, and WhatsApp order link", async () => {
  await withWebDb(async (db) => {
    const fixture = await createStoreFixture(db);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);

    const html = renderProductDetailPage(productPage);

    assert.match(html, /NGN 18,500\.00/);
    assert.match(html, /5 available/);
    assert.match(html, /Delivery estimate/);
    assert.match(html, /Return terms/);
    assert.match(html, /https:\/\/wa\.me\/\?text=/);
    assert.doesNotMatch(html, /2348012345678/);
    assert.match(html, new RegExp(`/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`));
    assert.match(html, /Order now/);
  });
});

test("public store and product pages render verified buyer review signals", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createDeliveredCheckoutFixture(db);

    await createOrderReview(db, {
      buyerId: checkout.buyer.id,
      orderId: checkout.order.id,
      rating: 5,
      comment: "Fast delivery and the wig matched the photos.",
    });

    const storefront = await getPublicStorefront(db, fixture.storeSlug);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(storefront);
    assert.ok(productPage);

    const storeHtml = renderStoreCataloguePage(storefront);
    const productHtml = renderProductDetailPage(productPage);

    assert.match(storeHtml, /5\.0\/5 from 1 review/);
    assert.match(storeHtml, /Fast delivery and the wig matched the photos/);
    assert.match(productHtml, /5\.0 out of 5 from 1 verified buyer review/);
    assert.match(productHtml, /Reviews for Lagos Glow Wig/);
  });
});

test("buyer reviews require delivered orders", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);

    await assert.rejects(
      () =>
        createOrderReview(db, {
          buyerId: checkout.buyer.id,
          orderId: checkout.order.id,
          rating: 5,
          comment: "Looks good.",
        }),
      /Only delivered orders can be reviewed/,
    );
  });
});

test("seller waitlist captures normalized WhatsApp phone idempotently", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const page = await fetch(`${baseUrl}/waitlist`);
      const pageBody = await page.text();
      const home = await fetch(baseUrl);
      const homeBody = await home.text();

      assert.equal(page.status, 200);
      assert.equal(home.status, 200);
      assert.match(pageBody, /Sell more without spending all day on WhatsApp/);
      assert.match(pageBody, /Never lose track of an order/);
      assert.match(pageBody, /Know when payment lands/);
      assert.match(pageBody, /Bring customers back/);
      assert.match(pageBody, /Get early access/);
      assert.doesNotMatch(pageBody.replace(/<style>[\s\S]*?<\/style>/, ""), /\b(?:AI|LLM|automation|intelligent)\b/i);
      assert.match(homeBody, /Just message Neo\./);
      assert.match(homeBody, /Buy what you need\. Sell what you have\. All inside WhatsApp\./);
      assert.doesNotMatch(homeBody, /action="\/waitlist" method="post"/);

      const joined = await fetch(`${baseUrl}/waitlist`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          phoneNumber: "0801 234 5678",
          consent: "yes",
          source: "seller_waitlist",
        }),
      });
      const joinedBody = await joined.text();
      const lead = await db.queryOne<{ phone_number: string; raw_phone_number: string; source: string; status: string }>(
        "SELECT phone_number, raw_phone_number, source, status FROM waitlist_leads",
      );

      assert.equal(joined.status, 201);
      assert.match(joinedBody, /You are on the seller waitlist/);
      assert.ok(lead);
      assert.equal(lead.phone_number, "+2348012345678");
      assert.equal(lead.raw_phone_number, "0801 234 5678");
      assert.equal(lead.source, "seller_waitlist");
      assert.equal(lead.status, "joined");

      const duplicate = await fetch(`${baseUrl}/waitlist`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          phoneNumber: "+234 801 234 5678",
          consent: "yes",
          source: "seller_waitlist",
        }),
      });
      const duplicateBody = await duplicate.text();
      const count = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM waitlist_leads"))?.count;

      assert.equal(duplicate.status, 200);
      assert.match(duplicateBody, /already on the seller waitlist/);
      assert.equal(count, 1);

      const invalid = await fetch(`${baseUrl}/waitlist`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: "12345", consent: "yes" }),
      });

      assert.equal(invalid.status, 400);

      const withoutConsent = await fetch(`${baseUrl}/waitlist`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: "0809 999 9999" }),
      });
      const withoutConsentBody = await withoutConsent.text();

      assert.equal(withoutConsent.status, 400);
      assert.match(withoutConsentBody, /Consent is required/);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM waitlist_leads"))?.count, 1);
    } finally {
      await close(server);
    }
  });
});

test("checkout page renders order summary, address fields, and payment option", async () => {
  await withWebDb(async (db) => {
    const fixture = await createStoreFixture(db);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);

    const html = renderCheckoutPage(productPage);

    assert.match(html, /Order summary/);
    assert.match(html, /Delivery address/);
    assert.match(html, /Pay by transfer/);
    assert.match(html, /Create order/);
    assert.match(html, /name="phoneNumber"/);
    assert.match(html, /name="quantity"/);
  });
});

test("checkout submit stores address, creates order, reserves stock, and initiates payment", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);

    const checkout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090001111",
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      quantity: 2,
      paymentMethod: "bank_transfer",
    });
    const buyer = await findUserByPhoneNumber(db, "+2348090001111");
    const payment = await paymentForOrder(db, checkout.order.id);
    const addressCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM addresses WHERE id = $1", [checkout.deliveryAddressId]))?.count ?? 0;
    const variant = await getProductVariant(db, productPage.selected.variant.id);

    assert.ok(buyer?.roles.includes("buyer"));
    assert.equal(addressCount, 1);
    assert.equal(checkout.order.deliveryAddressId, checkout.deliveryAddressId);
    assert.equal(checkout.order.status, "payment_pending");
    assert.equal(payment?.id, checkout.payment.id);
    assert.equal(checkout.payment.status, "pending");
    assert.equal(checkout.order.items[0]?.quantity, 2);
    assert.equal(checkout.payment.amount, 37_000_00);
    assert.equal(variant.availableForSale, 3);
  });
});

test("creator referral link redirects to checkout and attributes the buyer order", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const creatorUser = await createUser(db, {
      phoneNumber: "+2348091010101",
      roles: ["buyer"],
      name: "Ada Creator",
    });
    const creator = await createCreatorProfile(db, {
      actor: { actorType: "user", actorId: creatorUser.id },
      displayName: "Ada Creator",
      handle: "ada-creator",
      userId: creatorUser.id,
    });
    const campaign = await createAffiliateCampaign(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      merchantId: fixture.merchantId,
      title: "Creator launch",
      productIds: [fixture.productId],
      commissionType: "percentage",
      commissionValue: 1_000,
    });
    const link = await createAffiliateLink(db, {
      actor: { actorType: "user", actorId: fixture.ownerId },
      campaignId: campaign.id,
      creatorId: creator.id,
      code: "AdaCreator10",
    });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const redirect = await fetch(`${baseUrl}/r/${link.code}`, { redirect: "manual" });
      const location = redirect.headers.get("location");

      assert.equal(redirect.status, 303);
      assert.equal(location, `/stores/${fixture.storeSlug}/products/${fixture.productId}?ref=${link.code}`);

      const checkoutResponse = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout?ref=${link.code}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          buyerName: "Referral Buyer",
          phoneNumber: "+2348097770000",
          line1: "10 Referral Road",
          city: "Yaba",
          state: "Lagos",
          paymentMethod: "bank_transfer",
        }),
      });
      const body = await checkoutResponse.text();
      const order = await latestOrder(db);
      const events = await attributionEventsForOrder(db, order.id);
      const clickCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM attribution_events WHERE affiliate_link_id = $1 AND event_type = 'click'", [link.id]))?.count ?? 0;

      assert.equal(checkoutResponse.status, 201);
      assert.match(body, new RegExp(order.orderNumber));
      assert.equal(order.attributionId, link.id);
      assert.equal(events.length, 1);
      assert.equal(events[0]?.eventType, "order_created");
      assert.equal(clickCount, 1);
    } finally {
      await close(server);
    }
  });
});

test("checkout uses Paystack hosted checkout when payment mock mode is disabled", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const env: RuntimeEnv = { ...testEnv, MOCK_PAYMENT_PROVIDER: false, PAYSTACK_SECRET_KEY: "sk_test_paystack" };
    const server = createAppServer({ db, env });
    const originalFetch = globalThis.fetch;

    try {
      globalThis.fetch = (async (url, init) => {
        if (String(url) === "https://api.paystack.co/transaction/initialize") {
          const body = JSON.parse(String(init?.body)) as { reference: string; amount: number; callback_url?: string };
          assert.equal(body.amount, 18_500_00);
          assert.match(body.callback_url ?? "", /\/orders\/NEO-/);

          return new Response(
            JSON.stringify({
              status: true,
              data: {
                authorization_url: "https://checkout.paystack.test/pay/neo-web",
                reference: body.reference,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return originalFetch(url, init);
      }) as typeof fetch;

      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          buyerName: "Ada Buyer",
          phoneNumber: "0809 000 1111",
          line1: "4 Buyer Street",
          city: "Yaba",
          state: "Lagos",
          paymentMethod: "bank_transfer",
        }),
      });
      const body = await response.text();
      const order = await latestOrder(db);
      const payment = await paymentForOrder(db, order.id);

      assert.equal(response.status, 201);
      assert.match(body, /Open secure checkout/);
      assert.match(body, /https:\/\/checkout\.paystack\.test\/pay\/neo-web/);
      assert.equal(payment?.provider, "paystack");
      assert.equal(payment?.method, "payment_link");
      assert.equal(payment?.checkoutUrl, "https://checkout.paystack.test/pay/neo-web");
      assert.equal(order.status, "payment_pending");
    } finally {
      globalThis.fetch = originalFetch;
      await close(server);
    }
  });
});

test("Paystack webhook confirms payment and sends Meta WhatsApp updates when mocks are disabled", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const env: RuntimeEnv = {
      ...testEnv,
      MOCK_WHATSAPP_PROVIDER: false,
      MOCK_PAYMENT_PROVIDER: false,
      META_APP_SECRET: "meta-app-secret",
      META_WHATSAPP_ACCESS_TOKEN: "meta-token",
      META_WHATSAPP_BUSINESS_ACCOUNT_ID: "business-account",
      META_WHATSAPP_PHONE_NUMBER_ID: "phone-number",
      META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-token",
      PAYSTACK_SECRET_KEY: "sk_test_paystack",
    };
    const server = createAppServer({ db, env });
    const originalFetch = globalThis.fetch;
    const metaMessages: unknown[] = [];

    try {
      globalThis.fetch = (async (url, init) => {
        const target = String(url);

        if (target === "https://api.paystack.co/transaction/initialize") {
          const body = JSON.parse(String(init?.body)) as { reference: string };
          return new Response(
            JSON.stringify({
              status: true,
              data: {
                authorization_url: "https://checkout.paystack.test/pay/neo-webhook",
                reference: body.reference,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (target.startsWith("https://graph.facebook.com/")) {
          metaMessages.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ messages: [{ id: `wamid.${metaMessages.length}` }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        return originalFetch(url, init);
      }) as typeof fetch;

      const baseUrl = await listen(server);
      const checkoutResponse = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          buyerName: "Ada Buyer",
          phoneNumber: "0809 000 1111",
          line1: "4 Buyer Street",
          city: "Yaba",
          state: "Lagos",
          paymentMethod: "bank_transfer",
        }),
      });
      assert.equal(checkoutResponse.status, 201);

      const order = await latestOrder(db);
      const payment = await paymentForOrder(db, order.id);
      assert.ok(payment);
      const rawBody = JSON.stringify({
        event: "charge.success",
        data: {
          id: 45678,
          reference: payment.providerReference,
          status: "success",
          amount: payment.amount,
          currency: payment.currency,
          metadata: { orderId: order.id, orderNumber: order.orderNumber },
          paid_at: "2026-07-05T12:00:00.000Z",
          customer: { first_name: "Ada", last_name: "Buyer", email: "ada@example.com" },
        },
      });
      const signature = createHmac("sha512", "sk_test_paystack").update(rawBody).digest("hex");
      const webhookResponse = await fetch(`${baseUrl}/webhooks/paystack`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paystack-signature": signature,
        },
        body: rawBody,
      });
      await waitUntil(async () => {
        const outboundCount = await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events WHERE direction = 'outbound'");
        return (await paymentForOrder(db, order.id))?.status === "confirmed" && metaMessages.length === 2 && Number(outboundCount?.count ?? 0) === 2;
      });
      const confirmedOrder = await getOrder(db, order.id);
      const confirmedPayment = await paymentForOrder(db, order.id);
      const outbound = await db.query<{ provider: string; body: string }>("SELECT provider, body FROM message_events WHERE direction = 'outbound' ORDER BY created_at ASC, id ASC");

      assert.equal(webhookResponse.status, 200);
      assert.equal(confirmedPayment?.status, "confirmed");
      assert.equal(confirmedOrder.status, "paid");
      assert.equal(metaMessages.length, 2);
      assert.deepEqual(
        outbound.map((message) => message.provider),
        ["meta", "meta"],
      );
      assert.match(outbound[0]?.body ?? "", /Payment confirmed/);
      assert.match(outbound[1]?.body ?? "", /Prepare the order for dispatch/);

      const transferBody = JSON.stringify({
        event: "transfer.pending",
        data: {
          reference: "neo-test-transfer-webhook",
          transfer_code: "TRF_test_transfer_webhook",
          status: "pending",
          amount: 10_000,
          currency: "NGN",
          createdAt: "2026-07-05T12:05:00.000Z",
          updatedAt: "2026-07-05T12:05:00.000Z",
        },
      });
      const transferSignature = createHmac("sha512", "sk_test_paystack").update(transferBody).digest("hex");
      const transferWebhook = await fetch(`${baseUrl}/webhooks/paystack`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-paystack-signature": transferSignature },
        body: transferBody,
      });
      assert.equal(transferWebhook.status, 200);
      assert.equal((await db.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM inbox_events WHERE event_type = 'payout_callback' AND provider_event_id = $1",
        ["transfer.pending:neo-test-transfer-webhook:2026-07-05T12:05:00.000Z"],
      ))?.count, 1);
    } finally {
      globalThis.fetch = originalFetch;
      await close(server);
    }
  });
});

test("Flutterwave webhook confirms payment once and sends Meta WhatsApp updates", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const env: RuntimeEnv = {
      ...testEnv,
      MOCK_WHATSAPP_PROVIDER: false,
      MOCK_PAYMENT_PROVIDER: false,
      PAYMENT_PROVIDER: "flutterwave",
      META_APP_SECRET: "meta-app-secret",
      META_WHATSAPP_ACCESS_TOKEN: "meta-token",
      META_WHATSAPP_BUSINESS_ACCOUNT_ID: "business-account",
      META_WHATSAPP_PHONE_NUMBER_ID: "phone-number",
      META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-token",
      FLUTTERWAVE_SECRET_KEY: "FLWSECK_TEST-neo",
      FLUTTERWAVE_WEBHOOK_SECRET: "flutterwave-webhook",
    };
    const server = createAppServer({ db, env });
    const originalFetch = globalThis.fetch;
    const metaMessages: unknown[] = [];

    try {
      globalThis.fetch = (async (url, init) => {
        const target = String(url);
        if (target === "https://api.flutterwave.com/v3/payments") {
          return new Response(JSON.stringify({ status: "success", data: { link: "https://checkout.flutterwave.test/neo-webhook" } }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (target.startsWith("https://graph.facebook.com/")) {
          metaMessages.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ messages: [{ id: `wamid.flutterwave.${metaMessages.length}` }] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return originalFetch(url, init);
      }) as typeof fetch;

      const baseUrl = await listen(server);
      const checkoutResponse = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ buyerName: "Ada Buyer", phoneNumber: "0809 000 1111", line1: "4 Buyer Street", city: "Yaba", state: "Lagos", paymentMethod: "bank_transfer" }),
      });
      assert.equal(checkoutResponse.status, 201);

      const order = await latestOrder(db);
      const payment = await paymentForOrder(db, order.id);
      assert.ok(payment);
      const rawBody = JSON.stringify({ id: "wbk_http_flutterwave_1", type: "charge.completed", data: { id: 876, tx_ref: payment.providerReference, status: "succeeded", amount: payment.amount / 100, currency: payment.currency, created_at: "2026-07-12T12:00:00.000Z", customer: { name: "Ada Buyer" } } });
      const signature = createHmac("sha256", "flutterwave-webhook").update(rawBody).digest("base64");
      const sendWebhook = () => fetch(`${baseUrl}/webhooks/flutterwave`, { method: "POST", headers: { "content-type": "application/json", "flutterwave-signature": signature }, body: rawBody });
      const first = await sendWebhook();
      const second = await sendWebhook();
      const secondBody = (await second.json()) as { duplicate: boolean };

      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(secondBody.duplicate, true);
      await waitUntil(async () => (await paymentForOrder(db, order.id))?.status === "confirmed" && metaMessages.length === 2);
      assert.equal((await paymentForOrder(db, order.id))?.status, "confirmed");
      assert.equal((await getOrder(db, order.id)).status, "paid");
      assert.equal(metaMessages.length, 2);
    } finally {
      globalThis.fetch = originalFetch;
      await close(server);
    }
  });
});

test("order tracking page renders payment status, shipment milestones, and WhatsApp support", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);
    const checkout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090001111",
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      paymentMethod: "bank_transfer",
    });

    await processPaymentWebhook(db, {
      payload: {
        eventId: "track-payment-1",
        providerReference: checkout.payment.providerReference,
        status: "confirmed",
        confirmedAt: "2026-07-05T10:00:00.000Z",
      },
    });
    const shipment = await createShipment(db, {
      orderId: checkout.order.id,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: checkout.deliveryAddressId,
      actor: { actorType: "user", actorId: checkout.buyer.id },
    });
    await processTrackingWebhook(db, {
      payload: {
        eventId: "track-shipment-1",
        trackingNumber: shipment.trackingNumber,
        status: "in_transit",
        description: "Package is moving through Lagos",
        location: "Lagos",
        occurredAt: "2026-07-05T13:00:00.000Z",
      },
    });

    const trackingPage = await getOrderTrackingPage(db, checkout.order.orderNumber);
    assert.ok(trackingPage);
    const html = renderOrderTrackingPage(trackingPage);

    assert.match(html, new RegExp(checkout.order.orderNumber));
    assert.match(html, /Payment confirmed/);
    assert.match(html, /Package is moving through Lagos/);
    assert.match(html, /Tracking NEO-MOCK-/);
    assert.match(html, /Need help in WhatsApp/);
    assert.match(html, /Report an issue/);
    assert.match(html, /Open courier tracking/);
  });
});

test("dispute intake page renders issue choices and evidence upload", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    const disputePage = await getOrderDisputePage(db, checkout.order.orderNumber);
    assert.ok(disputePage);

    const html = renderDisputeIntakePage(disputePage);

    assert.match(html, /Report an issue/);
    assert.match(html, /Wrong item/);
    assert.match(html, /Damaged item/);
    assert.match(html, /Add evidence photo or video/);
    assert.match(html, new RegExp(checkout.order.orderNumber));
  });
});

test("seller dashboard page renders shell and onboarding progress", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);

    const html = renderSellerDashboardPage(await getSellerDashboardPage(db, { merchant, user: owner }));

    assert.match(html, /Neo Seller/);
    assert.match(html, /Ada Beauty Store/);
    assert.match(html, /Onboarding checklist/);
    assert.match(html, /4 of 5 complete/);
    assert.match(html, /Payout setup/);
  });
});

test("seller catalogue page renders products, create form, and listing helper panel", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);

    const html = renderSellerCataloguePage(await getSellerCataloguePage(db, { merchant, user: owner }));

    assert.match(html, /Catalogue studio/);
    assert.match(html, /Lagos Glow Wig/);
    assert.match(html, /Create product/);
    assert.match(html, /Listing helper/);
    assert.match(html, /Create and publish/);
  });
});

test("seller catalogue action creates, publishes, and edits stock", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);

    await submitSellerCatalogueAction(
      db,
      await getSellerCataloguePage(db, { merchant, user: owner }),
      new URLSearchParams({
        intent: "create_publish",
        title: "Ankara Maxi Dress",
        category: "fashion",
        description: "Ready-to-wear dress for weekend events.",
        priceNaira: "25000",
        stock: "3",
        variantName: "Medium",
        sku: "ANK-MED-001",
      }).toString(),
    );

    const page = await getSellerCataloguePage(db, { merchant, user: owner });
    const created = page.items.find((item) => item.product.title === "Ankara Maxi Dress");
    assert.ok(created);
    assert.equal(created.product.status, "published");
    assert.deepEqual(created.product.aiGeneratedFields?.source, "seller_dashboard");

    const variant = created.variants[0];
    assert.ok(variant);
    await submitSellerCatalogueAction(
      db,
      page,
      new URLSearchParams({
        intent: "save",
        productId: created.product.id,
        variantId: variant.id,
        title: "Ankara Maxi Dress",
        category: "fashion",
        description: "Updated seller dashboard copy.",
        priceNaira: "27000",
        stock: "8",
        variantName: "Medium",
        sku: "ANK-MED-001",
      }).toString(),
    );

    const updated = (await getSellerCataloguePage(db, { merchant, user: owner })).items.find((item) => item.product.id === created.product.id);
    assert.ok(updated);
    assert.equal(updated.availableForSale, 8);
    assert.equal(updated.variants[0]?.price, 27_000_00);
  });
});

test("seller orders page renders paid orders and fulfilment actions", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);

    const html = renderSellerOrdersPage(await getSellerOrdersPage(db, { merchant, user: owner }));

    assert.match(html, /Orders inbox/);
    assert.match(html, new RegExp(checkout.order.orderNumber));
    assert.match(html, /Confirm stock/);
    assert.match(html, /Payment: Confirmed/);
    assert.match(html, /Shipment: Not requested/);
  });
});

test("seller order actions quote then confirm dispatch", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);
    const session = { merchant, user: owner };

    let page = await getSellerOrderDetailPage(db, session, checkout.order.orderNumber);
    assert.ok(page);
    await submitSellerOrderAction(db, page, new URLSearchParams({ intent: "confirm_stock" }).toString());

    page = await getSellerOrderDetailPage(db, session, checkout.order.orderNumber);
    assert.ok(page);
    assert.equal(page.order.status, "accepted");
    await submitSellerOrderAction(db, page, new URLSearchParams({ intent: "mark_preparing" }).toString());

    page = await getSellerOrderDetailPage(db, session, checkout.order.orderNumber);
    assert.ok(page);
    assert.equal(page.order.status, "preparing");
    await submitSellerOrderAction(db, page, new URLSearchParams({ intent: "mark_ready" }).toString());

    page = await getSellerOrderDetailPage(db, session, checkout.order.orderNumber);
    assert.ok(page);
    assert.equal(page.order.status, "ready_for_dispatch");
    await submitSellerOrderAction(db, page, new URLSearchParams({ intent: "request_dispatch" }).toString());

    page = await getSellerOrderDetailPage(db, session, checkout.order.orderNumber);
    assert.ok(page?.pendingQuote);
    assert.equal(await shipmentForOrder(db, checkout.order.id), undefined);
    await submitSellerOrderAction(db, page, new URLSearchParams({ intent: "confirm_dispatch" }).toString());

    const updated = await getOrder(db, checkout.order.id);
    const shipment = await shipmentForOrder(db, checkout.order.id);
    assert.ok(shipment);
    assert.equal(updated.status, "ready_for_dispatch");
    assert.equal(updated.shipmentId, shipment.id);

    const html = renderSellerOrderDetailPage((await getSellerOrderDetailPage(db, session, checkout.order.orderNumber))!);
    assert.match(html, /Dispatch has been requested/);
    assert.match(html, /NEO-MOCK-/);
  });
});

test("seller order detail is scoped to the owning merchant", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    await createOtherSellerFixture(db);
    const otherOwner = await findUserByPhoneNumber(db, "+2348022223333");
    assert.ok(otherOwner);
    const otherMerchant = await merchantForOwner(db, otherOwner.id);
    assert.ok(otherMerchant);

    assert.equal(await getSellerOrderDetailPage(db, { merchant: otherMerchant, user: otherOwner }, checkout.order.orderNumber), undefined);
  });
});

test("seller payout ledger shows pending, eligible, and held order-linked payouts", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout: pendingCheckout } = await createPaidCheckoutFixture(db);
    const eligibleCheckout = await createPaidCheckoutForFixture(db, fixture, "+2348090002222", "eligible");
    const heldCheckout = await createPaidCheckoutForFixture(db, fixture, "+2348090003333", "held");

    const shipment = await createShipment(db, {
      orderId: eligibleCheckout.order.id,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: eligibleCheckout.deliveryAddressId,
      actor: { actorType: "user", actorId: fixture.ownerId },
    });
    await processTrackingWebhook(db, {
      payload: {
        eventId: "payout-delivered-1",
        trackingNumber: shipment.trackingNumber,
        status: "delivered",
        description: "Delivered to buyer",
      },
    });
    await transitionOrderStatus(db, eligibleCheckout.order.id, "completed", { actorType: "system", actorId: "payout-web-test" });
    const disputePage = await getOrderDisputePage(db, heldCheckout.order.orderNumber);
    assert.ok(disputePage);
    const evidencePath = await createPrivateUploadPath(db, testEnv, {
      orderId: heldCheckout.order.id,
      ownerUserId: heldCheckout.buyer.id,
      purpose: "dispute_evidence",
    });
    await submitOrderDispute(db, disputePage, {
      buyerPhoneNumber: "+2348090003333",
      type: "wrong_item",
      buyerClaim: "I received a different item.",
      evidenceUrls: [evidencePath],
    });

    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);
    const page = await getSellerPayoutsPage(db, { merchant, user: owner });
    const statuses = new Set(page.ledger.items.map((item) => item.payout.status));
    const html = renderSellerPayoutsPage(page);

    assert.deepEqual(statuses, new Set(["pending", "eligible", "held"]));
    assert.match(html, /Payout ledger/);
    assert.match(html, new RegExp(pendingCheckout.order.orderNumber));
    assert.match(html, new RegExp(eligibleCheckout.order.orderNumber));
    assert.match(html, new RegExp(heldCheckout.order.orderNumber));
    assert.match(html, /Track policy-derived pending, eligible, processing, paid, failed, and held net amounts/);
    assert.match(html, /Transfers paused/);
    assert.match(html, /Order has a dispute or refund review/);
  });
});

test("risk rules flag payout holds separately from monitor-only signals", () => {
  const flags = riskFlagsForMerchantContext({
    businessName: "Ada Beauty Store",
    failedPaymentCount: 2,
    merchantId: "merchant-1",
    merchantStatus: "active",
    openDisputeCount: 2,
    orderCount: 5,
    paidRefundReviewCount: 0,
    recentOrderCount: 12,
    verificationStatus: "pending",
  });

  const holdCodes = flags.filter((flag) => flag.holdPayouts).map((flag) => flag.code);
  const monitorCodes = flags.filter((flag) => !flag.holdPayouts).map((flag) => flag.code);

  assert.deepEqual(holdCodes, ["merchant_not_verified", "many_disputes"]);
  assert.deepEqual(monitorCodes, ["payment_mismatch", "order_spike"]);
  assert.equal(flags.find((flag) => flag.code === "merchant_not_verified")?.severity, "medium");
});

test("seller payout ledger holds delivered payouts when merchant risk flags require review", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);

    await updateMerchantVerificationStatus(db, merchant.id, "pending", { actorType: "admin", actorId: "risk-test" }, "KYC review pending.");
    const shipment = await createShipment(db, {
      orderId: checkout.order.id,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: checkout.deliveryAddressId,
      actor: { actorType: "admin", actorId: "risk-test" },
    });
    await processTrackingWebhook(db, {
      payload: {
        eventId: "risk-hold-delivered-1",
        trackingNumber: shipment.trackingNumber,
        status: "delivered",
        description: "Delivered to buyer",
      },
    });

    const page = await getSellerPayoutsPage(db, { merchant: await getMerchant(db, merchant.id), user: owner });
    const payout = page.ledger.items.find((item) => item.order.id === checkout.order.id)?.payout;
    const html = renderSellerPayoutsPage(page);

    assert.equal((await getOrder(db, checkout.order.id)).status, "delivered");
    assert.equal(payout?.status, "held");
    assert.match(payout?.reason ?? "", /Merchant verification is pending/);
    assert.match(html, /Payout review/);
    assert.match(html, /Merchant not verified/);
  });
});

test("seller payout ledger is scoped to the owning merchant", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    await createOtherSellerFixture(db);
    const otherOwner = await findUserByPhoneNumber(db, "+2348022223333");
    assert.ok(otherOwner);
    const otherMerchant = await merchantForOwner(db, otherOwner.id);
    assert.ok(otherMerchant);

    const html = renderSellerPayoutsPage(await getSellerPayoutsPage(db, { merchant: otherMerchant, user: otherOwner }));

    assert.doesNotMatch(html, new RegExp(checkout.order.orderNumber));
    assert.match(html, /No confirmed payments/);
  });
});

test("seller customer CRM segments buyers from merchant order history", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);
    const unpaidCheckout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090001111",
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      paymentMethod: "bank_transfer",
    });
    await createPaidCheckoutForFixture(db, fixture, "+2348090001111", "repeat");
    const inactiveCheckout = await createPaidCheckoutForFixture(db, fixture, "+2348090004444", "inactive");
    await db.execute("UPDATE orders SET created_at = $1, updated_at = $2 WHERE id = $3", ["2026-01-01T10:00:00.000Z", "2026-01-01T10:00:00.000Z", inactiveCheckout.order.id]);

    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);
    const page = await getSellerCustomersPage(db, { merchant, user: owner });
    const repeatCustomer = page.customers.find((customer) => customer.buyer.phoneNumber === "+2348090001111");
    const inactivePage = await getSellerCustomersPage(db, { merchant, user: owner }, { segment: "inactive" });
    const html = renderSellerCustomersPage(page);

    assert.ok(repeatCustomer);
    assert.deepEqual(new Set(repeatCustomer.segments), new Set(["unpaid", "repeat"]));
    assert.equal(page.counts.all, 2);
    assert.equal(page.counts.unpaid, 1);
    assert.equal(page.counts.repeat, 1);
    assert.deepEqual(
      inactivePage.customers.map((customer) => customer.buyer.phoneNumber),
      ["+2348090004444"],
    );
    assert.match(html, /Follow-ups/);
    assert.match(html, /Payment nudge/);
    assert.match(html, new RegExp(unpaidCheckout.order.orderNumber));
  });
});

test("seller customer CRM is scoped to the owning merchant", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    await createOtherSellerFixture(db);
    const otherOwner = await findUserByPhoneNumber(db, "+2348022223333");
    assert.ok(otherOwner);
    const otherMerchant = await merchantForOwner(db, otherOwner.id);
    assert.ok(otherMerchant);

    const html = renderSellerCustomersPage(await getSellerCustomersPage(db, { merchant: otherMerchant, user: otherOwner }));

    assert.doesNotMatch(html, new RegExp(checkout.order.orderNumber));
    assert.match(html, /No customers match this view yet/);
  });
});

test("dispute submit creates return case, links evidence, marks order disputed, and audits", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    const disputePage = await getOrderDisputePage(db, checkout.order.orderNumber);
    assert.ok(disputePage);
    const evidencePath = await createPrivateUploadPath(db, testEnv, {
      orderId: checkout.order.id,
      ownerUserId: checkout.buyer.id,
      purpose: "dispute_evidence",
    });

    const returnCase = await submitOrderDispute(db, disputePage, {
      buyerPhoneNumber: "+2348090001111",
      type: "wrong_item",
      buyerClaim: "I received a different item from what I ordered.",
      evidenceUrls: [evidencePath],
    });
    const updatedPage = await getOrderDisputePage(db, checkout.order.orderNumber);
    assert.ok(updatedPage);
    const order = await db.queryOne<{ status: string }>("SELECT status FROM orders WHERE id = $1", [checkout.order.id]);
    assert.ok(order);

    assert.equal(returnCase.status, "opened");
    assert.equal(returnCase.orderId, checkout.order.id);
    assert.deepEqual(returnCase.evidenceUrls, [evidencePath]);
    assert.equal(order.status, "disputed");
    assert.equal((await auditLogsForEntity(db, "return_case", returnCase.id)).at(-1)?.action, "return_case.opened");

    const html = renderReturnCaseStatusPage(updatedPage);
    assert.match(html, /Case opened/);
    assert.match(html, /DP-/);
    assert.match(html, /I received a different item/);
  });
});

test("dispute submit blocks a phone number that does not own the order", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    const disputePage = await getOrderDisputePage(db, checkout.order.orderNumber);
    assert.ok(disputePage);

    await assert.rejects(
      () =>
        submitOrderDispute(db, disputePage, {
          buyerPhoneNumber: "+2348011112222",
          type: "damaged",
          buyerClaim: "The item arrived damaged.",
          evidenceUrls: ["/uploads/not-real"],
        }),
      /does not match the buyer/,
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM return_cases"))?.count, 0);
  });
});

test("dispute submit validates private evidence uploads before storing a case", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    const disputePage = await getOrderDisputePage(db, checkout.order.orderNumber);
    assert.ok(disputePage);
    const receiptPath = await createPrivateUploadPath(db, testEnv, {
      orderId: checkout.order.id,
      ownerUserId: checkout.buyer.id,
      purpose: "payment_receipt",
    });

    for (const evidenceUrl of [
      "https://cdn.example/damage.jpg",
      "/uploads/not-real",
      receiptPath,
    ] as const) {
      await assert.rejects(
        () =>
          submitOrderDispute(db, disputePage, {
            buyerPhoneNumber: "+2348090001111",
            type: "damaged",
            buyerClaim: "The item arrived damaged.",
            evidenceUrls: [evidenceUrl],
          }),
        /must be uploaded through Neo private storage/,
      );
    }

    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM return_cases"))?.count, 0);
  });
});

test("admin dispute resolution transitions cases with an audit reason", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    const disputePage = await getOrderDisputePage(db, checkout.order.orderNumber);
    assert.ok(disputePage);
    const evidencePath = await createPrivateUploadPath(db, testEnv, {
      orderId: checkout.order.id,
      ownerUserId: checkout.buyer.id,
      purpose: "dispute_evidence",
    });
    const returnCase = await submitOrderDispute(db, disputePage, {
      buyerPhoneNumber: "+2348090001111",
      type: "wrong_item",
      buyerClaim: "I received a different shade from what I ordered.",
      evidenceUrls: [evidencePath],
    });

    assert.equal(canTransitionReturnCaseStatus("opened", "approved"), true);
    assert.equal(canTransitionReturnCaseStatus("approved", "rejected"), false);

    const updated = await resolveReturnCase(db, {
      actor: { actorType: "admin", actorId: "ops-admin-1" },
      merchantResponse: "Seller confirmed the wrong shade was packed.",
      nextStatus: "approved",
      resolution: "Approve replacement and ask seller to dispatch the correct item.",
      returnCaseId: returnCase.id,
    });
    const logs = await auditLogsForEntity(db, "return_case", returnCase.id);

    assert.equal(updated.status, "approved");
    assert.equal(updated.merchantResponse, "Seller confirmed the wrong shade was packed.");
    assert.match(updated.resolution ?? "", /Approve replacement/);
    assert.equal(logs.at(-1)?.action, "return_case.status_changed");
    assert.match(logs.at(-1)?.after_snapshot ?? "", /Approve replacement/);
    await assert.rejects(
      () =>
        resolveReturnCase(db, {
          actor: { actorType: "admin", actorId: "ops-admin-1" },
          nextStatus: "rejected",
          resolution: "Changed our mind.",
          returnCaseId: returnCase.id,
        }),
      /Cannot move case from approved to rejected/,
    );
  });
});

test("product link is viewable through the HTTP server", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${fixture.productId}`);
      const body = await response.text();

      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/html/);
      assert.match(body, /Lagos Glow Wig/);
      assert.match(body, /Continue in WhatsApp/);
      assert.doesNotMatch(body, /2348012345678/);
    } finally {
      await close(server);
    }
  });
});

test("checkout can be completed through the HTTP server", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          buyerName: "Ada Buyer",
          phoneNumber: "0809 000 1111",
          line1: "4 Buyer Street",
          city: "Yaba",
          state: "Lagos",
          paymentMethod: "bank_transfer",
        }),
      });
      const body = await response.text();

      assert.equal(response.status, 201);
      assert.match(body, /Order created/);
      assert.match(body, /Mock Bank/);
      assert.match(body, /Track order/);
      assert.match(body, /\/orders\/NEO-/);
      assert.match(body, /Return to Neo WhatsApp/);
      assert.doesNotMatch(body, /2348012345678/);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 1);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 1);
      assert.ok((await findUserByPhoneNumber(db, "+2348090001111"))?.roles.includes("buyer"));

      const order = await db.queryOne<{ order_number: string }>("SELECT order_number FROM orders LIMIT 1");
      assert.ok(order);
      const lockedTrackingResponse = await fetch(`${baseUrl}/orders/${order.order_number}`);
      const lockedTrackingBody = await lockedTrackingResponse.text();
      const buyerCookie = await buyerOrderCookieFor(db, baseUrl, order.order_number, "0809 000 1111");
      const trackingResponse = await fetch(`${baseUrl}/orders/${order.order_number}`, { headers: { cookie: buyerCookie } });
      const trackingBody = await trackingResponse.text();

      assert.equal(lockedTrackingResponse.status, 200);
      assert.match(lockedTrackingBody, /Secure order access/);
      assert.doesNotMatch(lockedTrackingBody, /Payment pending/);
      assert.equal(trackingResponse.status, 200);
      assert.match(trackingBody, /Order tracking/);
      assert.match(trackingBody, /Payment pending/);
      assert.match(trackingBody, /Courier assignment/);
    } finally {
      await close(server);
    }
  });
});

test("repeated buyer tracking claims send one order-specific WhatsApp link", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);
    const checkout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090001111",
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      paymentMethod: "bank_transfer",
    });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const claim = () => fetch(`${baseUrl}/orders/${checkout.order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: "+2348090001111" }),
      });
      const first = await claim();
      const second = await claim();
      const secondBody = await second.text();
      const challengeCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_order_auth_challenges WHERE order_id = $1", [checkout.order.id]))?.count ?? 0;
      const links = await db.query<{ body: string }>("SELECT body FROM message_events WHERE direction = 'outbound' AND body LIKE 'Secure tracking for order %'");

      assert.equal(first.status, 202);
      assert.equal(second.status, 202);
      assert.equal(challengeCount, 1);
      assert.equal(links.length, 1);
      assert.match(links[0]?.body ?? "", new RegExp(checkout.order.orderNumber));
      assert.match(links[0]?.body ?? "", /expires in 15 minutes/i);
      assert.match(secondBody, /already sent/i);
    } finally {
      await close(server);
    }
  });
});

test("buyer submits payment proof from authenticated order tracking", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
      assert.ok(productPage);
      const checkout = await submitCheckout(db, productPage, {
        buyerName: "Ada Buyer",
        phoneNumber: "+2348090001111",
        line1: "4 Buyer Street",
        city: "Yaba",
        state: "Lagos",
        paymentMethod: "bank_transfer",
      });
      const buyerCookie = await buyerOrderCookieFor(db, baseUrl, checkout.order.orderNumber, "+2348090001111");
      const trackingResponse = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}`, { headers: { cookie: buyerCookie } });
      const trackingBody = await trackingResponse.text();
      const csrfToken = extractCsrfToken(trackingBody);

      const blocked = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/receipt`, {
        method: "POST",
        headers: { cookie: buyerCookie },
        body: receiptProofForm(),
      });
      const submitted = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/receipt`, {
        method: "POST",
        headers: { cookie: buyerCookie },
        body: receiptProofForm(csrfToken),
        redirect: "manual",
      });
      const receipt = await latestPaymentReceiptForPayment(db, checkout.payment.id);
      const updatedResponse = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}`, { headers: { cookie: buyerCookie } });
      const updatedBody = await updatedResponse.text();
      const uploadId = receipt?.receiptUrl.split("/").pop();
      assert.ok(uploadId);
      const proofResponse = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/uploads/${uploadId}`, { headers: { cookie: buyerCookie } });

      assert.equal(blocked.status, 403);
      assert.equal(submitted.status, 303);
      assert.equal(submitted.headers.get("location"), `/orders/${checkout.order.orderNumber}`);
      assert.equal(receipt?.status, "pending_review");
      assert.match(receipt?.receiptUrl ?? "", /^\/uploads\/[0-9a-f-]{36}$/);
      assert.match(updatedBody, /Receipt uploaded/);
      assert.match(updatedBody, /Neo ops is reviewing/);
      assert.equal(proofResponse.status, 200);
      assert.match(proofResponse.headers.get("content-type") ?? "", /application\/pdf/);
      assert.match(proofResponse.headers.get("cache-control") ?? "", /no-store/);
    } finally {
      await close(server);
    }
  });
});

test("buyer submits a delivery review from authenticated order tracking", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createDeliveredCheckoutFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const buyerCookie = await buyerOrderCookieFor(db, baseUrl, checkout.order.orderNumber, "+2348090001111");
      const trackingResponse = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}`, { headers: { cookie: buyerCookie } });
      const trackingBody = await trackingResponse.text();
      const csrfToken = extractCsrfToken(trackingBody);

      assert.match(trackingBody, /Review this order/);

      const blocked = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/review`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: buyerCookie },
        body: new URLSearchParams({ rating: "5", comment: "Smooth delivery." }),
      });
      const submitted = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/review`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: buyerCookie },
        body: new URLSearchParams({ csrfToken, rating: "5", comment: "Smooth delivery." }),
        redirect: "manual",
      });
      const review = await reviewForOrder(db, checkout.order.id);
      const updatedResponse = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}`, { headers: { cookie: buyerCookie } });
      const updatedBody = await updatedResponse.text();
      const duplicate = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/review`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: buyerCookie },
        body: new URLSearchParams({ csrfToken, rating: "4" }),
      });

      assert.equal(blocked.status, 403);
      assert.equal(submitted.status, 303);
      assert.equal(submitted.headers.get("location"), `/orders/${checkout.order.orderNumber}`);
      assert.equal(review?.rating, 5);
      assert.equal(review?.comment, "Smooth delivery.");
      assert.match(updatedBody, /Your review/);
      assert.match(updatedBody, /Smooth delivery/);
      assert.equal(duplicate.status, 400);
    } finally {
      await close(server);
    }
  });
});

test("dispute can be submitted through the HTTP server", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const buyerCookie = await buyerOrderCookieFor(db, baseUrl, checkout.order.orderNumber, "+2348090001111");
      const response = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/dispute`, {
        method: "POST",
        headers: { cookie: buyerCookie },
        body: disputeEvidenceForm({
          buyerPhoneNumber: "0809 000 1111",
          issueType: "wrong_item",
          buyerClaim: "I received a different item from what I ordered.",
        }),
      });
      const body = await response.text();
      const row = await db.queryOne<{ evidence_urls_json: string }>("SELECT evidence_urls_json FROM return_cases LIMIT 1");
      const evidencePath = (row ? (JSON.parse(row.evidence_urls_json) as string[]) : [])[0] ?? "";

      assert.equal(response.status, 201);
      assert.match(body, /Case opened/);
      assert.match(body, /WhatsApp support/);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM return_cases"))?.count, 1);
      assert.match(evidencePath, /^\/uploads\/[0-9a-f-]{36}$/);
    } finally {
      await close(server);
    }
  });
});

test("seller dashboard claim flow sends a WhatsApp magic link and shows only owned merchant data", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    await createOtherSellerFixture(db);
    const server = createAppServer({ db, env: { ...testEnv, RETENTION_SELLER_ATTENTION_ENABLED: true } });

    try {
      const baseUrl = await listen(server);
      const claimResponse = await fetch(`${baseUrl}/seller/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          phoneNumber: "0801 234 5678",
        }),
      });
      const claimBody = await claimResponse.text();
      const outbound = await db.queryOne<{ raw_payload: string }>("SELECT raw_payload FROM message_events WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1");
      const token = outbound ? JSON.stringify(JSON.parse(outbound.raw_payload)).match(/token=([^"\\]+)/)?.[1] : undefined;

      assert.equal(claimResponse.status, 202);
      assert.match(claimBody, /Magic link sent/);
      assert.ok(token);

      const verifyResponse = await fetch(`${baseUrl}/seller/verify?token=${token}`, { redirect: "manual" });
      const cookie = verifyResponse.headers.get("set-cookie");

      assert.equal(verifyResponse.status, 303);
      assert.equal(verifyResponse.headers.get("location"), "/seller");
      assert.match(cookie ?? "", /HttpOnly/);

      const dashboardResponse = await fetch(`${baseUrl}/seller`, {
        headers: {
          cookie: cookie?.split(";")[0] ?? "",
        },
      });
      const dashboardBody = await dashboardResponse.text();

      assert.equal(dashboardResponse.status, 200);
      assert.match(dashboardBody, /Ada Beauty Store/);
      assert.match(dashboardBody, /Onboarding checklist/);
      assert.match(dashboardBody, /WhatsApp connection/);
      assert.match(dashboardBody, /Payout setup/);
      assert.doesNotMatch(dashboardBody, /Bola Gadgets/);

      const attentionResponse = await fetch(`${baseUrl}/seller/attention`, {
        headers: { cookie: cookie?.split(";")[0] ?? "" },
      });
      const attentionBody = await attentionResponse.text();
      assert.equal(attentionResponse.status, 200);
      assert.match(attentionBody, /attention centre/i);
      assert.doesNotMatch(attentionBody, /Bola Gadgets/);
    } finally {
      await close(server);
    }
  });
});

test("seller dashboard notifications use the outbox without calling Meta inline", async () => {
  await withWebDbAsync(async (db) => {
    await createStoreFixture(db);
    let sends = 0;
    const provider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      sendMessage(message) {
        sends += 1;
        return mockWhatsAppProvider.sendMessage(message);
      },
    };
    const server = createAppServer({
      db,
      env: { ...testEnv, PROCESS_ROLE: "web", WHATSAPP_DELIVERY_MODE: "outbox" },
      whatsappProvider: provider,
    });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/seller/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: "0801 234 5678" }),
      });
      const command = await db.queryOne<{ status: string; idempotency_key: string }>("SELECT status, idempotency_key FROM outbox_commands WHERE command_type = 'whatsapp_send'");

      assert.equal(response.status, 202);
      assert.equal(sends, 0);
      assert.equal(command?.status, "pending");
      assert.match(command?.idempotency_key ?? "", /^seller-challenge:/);
    } finally {
      await close(server);
    }
  });
});

test("seller catalogue can create a published product through the HTTP server", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const csrfToken = await csrfTokenForPath(baseUrl, "/seller/catalogue", cookie);
      const response = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          intent: "create_publish",
          title: "Ankara Maxi Dress",
          category: "fashion",
          description: "Ready-to-wear dress for weekend events.",
          priceNaira: "25000",
          stock: "3",
          variantName: "Medium",
          sku: "ANK-MED-001",
        }),
        redirect: "manual",
      });

      assert.equal(response.status, 303);
      assert.equal(response.headers.get("location"), "/seller/catalogue");

      const catalogueResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        headers: { cookie },
      });
      const body = await catalogueResponse.text();
      const product = await db.queryOne<{ status: string }>("SELECT status FROM products WHERE title = $1", ["Ankara Maxi Dress"]);

      assert.equal(catalogueResponse.status, 200);
      assert.equal(product?.status, "published");
      assert.match(body, /Ankara Maxi Dress/);
      assert.match(body, /Listing helper/);
    } finally {
      await close(server);
    }
  });
});

test("seller orders inbox processes a paid order through the HTTP server", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const inboxResponse = await fetch(`${baseUrl}/seller/orders`, {
        headers: { cookie },
      });
      const inboxBody = await inboxResponse.text();

      assert.equal(inboxResponse.status, 200);
      assert.match(inboxBody, new RegExp(checkout.order.orderNumber));
      assert.match(inboxBody, /Confirm stock/);
      const csrfToken = extractCsrfToken(inboxBody);

      for (const intent of ["confirm_stock", "mark_preparing", "mark_ready", "request_dispatch", "confirm_dispatch"]) {
        const response = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            cookie,
          },
          body: new URLSearchParams({ csrfToken, intent }),
          redirect: "manual",
        });
        assert.equal(response.status, 303);
        assert.equal(response.headers.get("location"), `/seller/orders/${checkout.order.orderNumber}`);
      }

      const order = await getOrder(db, checkout.order.id);
      const shipment = await shipmentForOrder(db, checkout.order.id);
      const detailResponse = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
        headers: { cookie },
      });
      const detailBody = await detailResponse.text();

      assert.equal(order.status, "ready_for_dispatch");
      assert.ok(shipment);
      assert.equal(order.shipmentId, shipment.id);
      assert.equal(detailResponse.status, 200);
      assert.match(detailBody, /Dispatch has been requested/);
      assert.match(detailBody, /NEO-MOCK-/);
    } finally {
      await close(server);
    }
  });
});

test("concurrent dispatch confirmations book the provider exactly once", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    let bookingCalls = 0;
    const provider: LogisticsProvider = {
      name: "mock",
      quoteShipment: (request) => ({ providerReference: "concurrent-quote", fee: 250_000, currency: request.currency, promisedDeliveryWindow: "Today" }),
      async createShipment(request) { bookingCalls += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return { providerReference: "concurrent-booking", trackingNumber: "MOCK-CONCURRENT", status: "booked", quotedFee: request.quote.fee, promisedDeliveryWindow: request.quote.promisedDeliveryWindow }; },
      parseTrackingWebhook: () => { throw new Error("Not used"); },
    };
    const server = createAppServer({ db, env: testEnv, logisticsProvider: provider });
    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const csrfToken = await csrfTokenForPath(baseUrl, `/seller/orders/${checkout.order.orderNumber}`, cookie);
      for (const intent of ["confirm_stock", "mark_preparing", "mark_ready", "request_dispatch"]) {
        const response = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent }), redirect: "manual" });
        assert.equal(response.status, 303);
      }
      const confirm = () => fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "confirm_dispatch" }), redirect: "manual" });
      const [first, second] = await Promise.all([confirm(), confirm()]);
      assert.equal(first.status, 303);
      assert.equal(second.status, 303);
      assert.equal(bookingCalls, 1);
      assert.equal((await shipmentForOrder(db, checkout.order.id))?.trackingNumber, "MOCK-CONCURRENT");
    } finally {
      await close(server);
    }
  });
});

test("seller payout ledger is viewable through the HTTP server", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const response = await fetch(`${baseUrl}/seller/payouts`, {
        headers: { cookie },
      });
      const body = await response.text();

      assert.equal(response.status, 200);
      assert.match(body, /Payout ledger/);
      assert.match(body, new RegExp(checkout.order.orderNumber));
      assert.match(body, /View linked order/);
      assert.match(body, /Bank details are managed with Neo support/);
    } finally {
      await close(server);
    }
  });
});

test("seller queues an eligible payout through the protected web outbox and ops can observe it", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    for (const status of ["accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered", "completed"] as const) await transitionOrderStatus(db, checkout.order.id, status, { actorType: "system", actorId: "web-payout-execution" });
    const owner = await getUser(db, fixture.ownerId);
    const merchant = await getMerchant(db, fixture.merchantId);
    const payout = (await getSellerPayoutsPage(db, { merchant, user: owner })).ledger.items[0]!.payout;
    const admin = await createUser(db, { phoneNumber: "+2348077770188", roles: ["ops_admin"], name: "Payout Observer" });
    const payoutProvider = createMockPayoutProvider();
    const started = await startPayoutVerification(db, { actor: { actorType: "user", actorId: owner.id }, callbackUrl: "https://app.example.test/seller/payout-verification", consent: true, encryptionSecret: testEnv.AUTH_SESSION_SECRET!, ownerId: merchant.id, ownerType: "merchant", provider: payoutProvider, source: "web" });
    await refreshPayoutVerification(db, { actor: { actorType: "user", actorId: owner.id }, attemptId: started.attempt.id, encryptionSecret: testEnv.AUTH_SESSION_SECRET!, ownerId: merchant.id, ownerType: "merchant", provider: payoutProvider });
    await reviewPayoutVerification(db, { actor: { actorType: "admin", actorId: admin.id }, attemptId: started.attempt.id, decision: "approve", notes: "Web payout recipient reviewed.", ownerId: merchant.id, ownerType: "merchant" });
    const server = createAppServer({ db, env: { ...testEnv, PROCESS_ROLE: "web", PAYOUT_TRANSFERS_ENABLED: true }, payoutProvider });
    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const page = await fetch(`${baseUrl}/seller/payouts`, { headers: { cookie } });
      const pageBody = await page.text();
      const csrfToken = extractCsrfToken(pageBody);
      assert.match(pageBody, /Controlled transfers enabled/);
      assert.match(pageBody, /Send through payout provider/);
      const queued = await fetch(`${baseUrl}/seller/payouts`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, payoutId: payout.id }), redirect: "manual" });
      assert.equal(queued.status, 303);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM payout_transfer_attempts WHERE payout_id = $1", [payout.id]))?.status, "queued");
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM outbox_commands WHERE command_type = 'payout_transfer' AND aggregate_id = $1", [payout.id]))?.status, "pending");

      const claim = await fetch(`${baseUrl}/admin/claim`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phoneNumber: admin.phoneNumber }) });
      assert.equal(claim.status, 202);
      const adminCookie = await adminCookieFor(db, baseUrl);
      const operations = await fetch(`${baseUrl}/admin/payout-execution`, { headers: { cookie: adminCookie } });
      const operationsBody = await operations.text();
      assert.equal(operations.status, 200);
      assert.match(operationsBody, /Payout execution/);
      assert.match(operationsBody, /Queued/);
      assert.match(operationsBody, /Signed callbacks, provider polling, and audited resolution/);
      const blockedBalance = await fetch(`${baseUrl}/admin/payout-execution`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: adminCookie }, body: new URLSearchParams({ action: "refresh_balance" }), redirect: "manual" });
      assert.equal(blockedBalance.status, 403);
      const adminCsrf = extractCsrfToken(operationsBody);
      const refreshedBalance = await fetch(`${baseUrl}/admin/payout-execution`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: adminCookie }, body: new URLSearchParams({ action: "refresh_balance", csrfToken: adminCsrf }), redirect: "manual" });
      assert.equal(refreshedBalance.status, 303);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_provider_balance_snapshots"))?.count, 1);
      const payoutEvent = JSON.stringify({ eventId: "web-payout-callback-unknown", status: "pending", providerReference: "TRF_web_unknown", idempotencyKey: "payout:web:unknown", amount: payout.amount, currency: "NGN", occurredAt: "2026-07-15T12:00:00.000Z" });
      const rejectedCallback = await fetch(`${baseUrl}/webhooks/payout`, { method: "POST", headers: { "content-type": "application/json", "x-paystack-signature": "invalid" }, body: payoutEvent });
      assert.equal(rejectedCallback.status, 401);
      const callbackHeaders = { "content-type": "application/json", "x-paystack-signature": payoutProvider.callbackSignature(payoutEvent) };
      const acceptedCallback = await fetch(`${baseUrl}/webhooks/payout`, { method: "POST", headers: callbackHeaders, body: payoutEvent });
      const duplicateCallback = await fetch(`${baseUrl}/webhooks/payout`, { method: "POST", headers: callbackHeaders, body: payoutEvent });
      assert.equal(acceptedCallback.status, 200);
      assert.equal(duplicateCallback.status, 200);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inbox_events WHERE event_type = 'payout_callback' AND provider_event_id = 'web-payout-callback-unknown'"))?.count, 1);
    } finally {
      await close(server);
    }
  });
});

test("ops admins acknowledge and resolve financial reconciliation divergence through the protected surface", async () => {
  await withWebDbAsync(async (db) => {
    const admin = await createUser(db, { phoneNumber: "+2348077770199", roles: ["ops_admin"], name: "Reconciliation Owner" });
    const divergence = await reconcileFinancialPeriod(db, {
      actor: { actorType: "system", actorId: "financial-reconciliation-worker" },
      environment: "production-lagos-1",
      provider: "paystack",
      currency: "NGN",
      periodStart: "2026-07-15T00:00:00.000Z",
      periodEnd: "2026-07-16T00:00:00.000Z",
      providerOpeningBalance: 0,
      providerMovementTotal: 1,
      providerClosingBalance: 1,
      providerReference: "WEB-DIVERGENCE",
      operationsOwnerId: admin.id,
      evidence: { source: "web-test" },
    });
    const recovery = await reconcileFinancialPeriod(db, {
      actor: { actorType: "system", actorId: "financial-reconciliation-worker" },
      environment: "production-lagos-1",
      provider: "paystack",
      currency: "NGN",
      periodStart: "2026-07-16T00:00:00.000Z",
      periodEnd: "2026-07-17T00:00:00.000Z",
      providerOpeningBalance: 0,
      providerMovementTotal: 0,
      providerClosingBalance: 0,
      providerReference: "WEB-RECOVERY",
      operationsOwnerId: admin.id,
      evidence: { source: "web-test-recovery" },
    });
    const caseId = (await db.queryOne<{ id: string }>("SELECT id FROM financial_reconciliation_cases WHERE opened_period_id = $1", [divergence.id]))!.id;
    const adminSession = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, admin.phoneNumber)).token);
    const cookie = adminSessionCookie(adminSession, testEnv.AUTH_SESSION_SECRET!);
    const server = createAppServer({ db, env: testEnv });
    try {
      const baseUrl = await listen(server);
      const unauthenticated = await fetch(`${baseUrl}/admin/financial-reconciliation`);
      assert.equal(unauthenticated.status, 200);
      assert.match(await unauthenticated.text(), /admin access/i);
      const page = await fetch(`${baseUrl}/admin/financial-reconciliation`, { headers: { cookie } });
      const pageBody = await page.text();
      assert.equal(page.status, 200);
      assert.match(pageBody, /Financial reconciliation/);
      assert.match(pageBody, /Critical/);
      assert.match(pageBody, /Paystack/);
      assert.match(pageBody, /movement 1/);
      const csrfToken = extractCsrfToken(pageBody);
      const blocked = await fetch(`${baseUrl}/admin/financial-reconciliation`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ action: "acknowledge", caseId, note: "Cross-site attempt." }),
        redirect: "manual",
      });
      assert.equal(blocked.status, 403);
      const acknowledged = await fetch(`${baseUrl}/admin/financial-reconciliation`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, action: "acknowledge", caseId, note: "Investigating provider settlement evidence." }),
        redirect: "manual",
      });
      assert.equal(acknowledged.status, 303);
      const resolvePage = await fetch(`${baseUrl}/admin/financial-reconciliation`, { headers: { cookie } });
      const resolveToken = extractCsrfToken(await resolvePage.text());
      const resolved = await fetch(`${baseUrl}/admin/financial-reconciliation`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken: resolveToken, action: "resolve", caseId, recoveryPeriodId: recovery.id, note: "Balanced recovery evidence reviewed." }),
        redirect: "manual",
      });
      assert.equal(resolved.status, 303);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM financial_reconciliation_cases WHERE id = $1", [caseId]))?.status, "resolved");
    } finally {
      await close(server);
    }
  });
});

test("seller resolves and confirms a payout account through the protected dashboard", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const server = createAppServer({ db, env: testEnv });
    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const csrfToken = await csrfTokenForPath(baseUrl, "/seller/payout-account", cookie);
      const resolved = await fetch(`${baseUrl}/seller/payout-account`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "resolve", bankCode: "058", accountNumber: "0123456789" }), redirect: "manual" });
      assert.equal(resolved.status, 303);
      const account = await db.queryOne<{ id: string }>("SELECT id FROM merchant_payout_accounts ORDER BY created_at DESC, id DESC LIMIT 1");
      assert.ok(account);
      const confirmed = await fetch(`${baseUrl}/seller/payout-account`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "confirm", payoutAccountId: account.id }), redirect: "manual" });
      assert.equal(confirmed.status, 303);
      const page = await fetch(`${baseUrl}/seller/payout-account`, { headers: { cookie } });
      const body = await page.text();
      assert.match(body, /NEO TEST MERCHANT/);
      assert.match(body, /ending 6789/);
      assert.doesNotMatch(body, /0123456789/);
      assert.equal((await db.queryOne<{ kyc_level: string }>("SELECT kyc_level FROM merchants LIMIT 1"))?.kyc_level, "bank_verified");
    } finally {
      await close(server);
    }
  });
});

test("seller starts hosted payout verification and ops reviews only masked recipient details", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const admin = await createUser(db, { phoneNumber: "+2348077770099", roles: ["ops_admin"], name: "Payout Ops" });
    const payoutProvider = createMockPayoutProvider();
    const server = createAppServer({ db, env: testEnv, payoutProvider });
    try {
      const baseUrl = await listen(server);
      const sellerCookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const sellerCsrf = await csrfTokenForPath(baseUrl, "/seller/payout-verification", sellerCookie);
      const started = await fetch(`${baseUrl}/seller/payout-verification`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: sellerCookie }, body: new URLSearchParams({ csrfToken: sellerCsrf, intent: "start", consent: "yes" }), redirect: "manual" });
      assert.equal(started.status, 303);
      assert.match(started.headers.get("location") ?? "", /^https:\/\/verify\.example\.test\//);
      const attempt = await db.queryOne<{ id: string }>("SELECT id FROM payout_verification_attempts WHERE owner_type = 'merchant' AND owner_id = $1", [fixture.merchantId]);
      assert.ok(attempt);
      const refreshed = await fetch(`${baseUrl}/seller/payout-verification`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: sellerCookie }, body: new URLSearchParams({ csrfToken: sellerCsrf, intent: "refresh", attemptId: attempt.id }), redirect: "manual" });
      assert.equal(refreshed.status, 303);
      const sellerPage = await fetch(`${baseUrl}/seller/payout-verification`, { headers: { cookie: sellerCookie } });
      const sellerBody = await sellerPage.text();
      assert.match(sellerBody, /Operations review pending/);
      assert.doesNotMatch(sellerBody, /RCP_mock/);
      assert.doesNotMatch(sellerBody, /BVN.*input|NIN.*input/i);

      const adminClaim = await fetch(`${baseUrl}/admin/claim`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phoneNumber: admin.phoneNumber }) });
      assert.equal(adminClaim.status, 202);
      const adminCookie = await adminCookieFor(db, baseUrl);
      const queue = await fetch(`${baseUrl}/admin/payout-verification`, { headers: { cookie: adminCookie } });
      const queueBody = await queue.text();
      const adminCsrf = extractCsrfToken(queueBody);
      assert.match(queueBody, /Payout recipient review/);
      assert.match(queueBody, /ending 4242/);
      assert.doesNotMatch(queueBody, /RCP_mock/);
      const decision = await fetch(`${baseUrl}/admin/payout-verification`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: adminCookie }, body: new URLSearchParams({ csrfToken: adminCsrf, attemptId: attempt.id, ownerType: "merchant", ownerId: fixture.merchantId, decision: "approve", notes: "Hosted result, ownership, and risk state reviewed." }), redirect: "manual" });
      assert.equal(decision.status, 303);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM payout_eligibilities WHERE owner_type = 'merchant' AND owner_id = $1", [fixture.merchantId]))?.status, "eligible");
      assert.equal(admin.roles.includes("ops_admin"), true);
    } finally {
      await close(server);
    }
  });
});

test("creator without a merchant uses a creator-scoped magic link for hosted payout verification", async () => {
  await withWebDbAsync(async (db) => {
    const user = await createUser(db, { phoneNumber: "+2348092223344", roles: ["creator"], name: "Ada Creator" });
    const creator = await createCreatorProfile(db, { actor: { actorType: "user", actorId: user.id }, displayName: "Ada Finds", handle: "ada-finds-payout", userId: user.id });
    const payoutProvider = createMockPayoutProvider();
    const server = createAppServer({ db, env: testEnv, payoutProvider });
    try {
      const baseUrl = await listen(server);
      const claim = await fetch(`${baseUrl}/creator/claim`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phoneNumber: user.phoneNumber }) });
      assert.equal(claim.status, 202);
      const outbound = await db.queryOne<{ raw_payload: string }>("SELECT raw_payload FROM message_events WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1");
      const token = outbound ? JSON.stringify(JSON.parse(outbound.raw_payload)).match(/token=([^"\\]+)/)?.[1] : undefined;
      assert.ok(token);
      const verified = await fetch(`${baseUrl}/creator/verify?token=${token}`, { redirect: "manual" });
      const cookie = verified.headers.get("set-cookie")?.split(";")[0];
      assert.equal(verified.status, 303);
      assert.equal(verified.headers.get("location"), "/creator/payouts");
      assert.ok(cookie);
      assert.ok(cookie.startsWith("neo_creator_session="));
      const payouts = await fetch(`${baseUrl}/creator/payouts`, { headers: { cookie } });
      assert.equal(payouts.status, 200);
      assert.match(await payouts.text(), /Creator payouts/);
      const csrfToken = await csrfTokenForPath(baseUrl, "/creator/payout-verification", cookie);
      const started = await fetch(`${baseUrl}/creator/payout-verification`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "start", consent: "yes" }), redirect: "manual" });
      assert.equal(started.status, 303);
      assert.match(started.headers.get("location") ?? "", /^https:\/\/verify\.example\.test\//);
      assert.equal((await db.queryOne<{ owner_type: string; owner_id: string }>("SELECT owner_type, owner_id FROM payout_verification_attempts"))?.owner_type, "creator");
      assert.equal((await db.queryOne<{ owner_id: string }>("SELECT owner_id FROM payout_verification_attempts"))?.owner_id, creator.id);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants"))?.count, 0);
    } finally {
      await close(server);
    }
  });
});

test("seller customer follow-up queues the same durable action path used by WhatsApp", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);
    const checkout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090001111",
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      paymentMethod: "bank_transfer",
    });
    const buyer = await findUserByPhoneNumber(db, "+2348090001111");
    assert.ok(buyer);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const pageResponse = await fetch(`${baseUrl}/seller/customers`, {
        headers: { cookie },
      });
      const pageBody = await pageResponse.text();

      assert.equal(pageResponse.status, 200);
      assert.match(pageBody, /Follow-ups/);
      assert.match(pageBody, new RegExp(checkout.order.orderNumber));
      const csrfToken = extractCsrfToken(pageBody);

      const sendResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({ buyerId: buyer.id, csrfToken, template: "payment_reminder" }),
        redirect: "manual",
      });
      const command = await db.queryOne<{ provider: string; status: string; canonical_payload_json: string }>("SELECT provider, status, canonical_payload_json FROM outbox_commands WHERE aggregate_type = 'seller_customer'");

      assert.equal(sendResponse.status, 303);
      assert.equal(sendResponse.headers.get("location"), "/seller/customers");
      assert.equal(command?.provider, "mock");
      assert.equal(command?.status, "pending");
      assert.match(command?.canonical_payload_json ?? "", new RegExp(checkout.order.orderNumber));
      assert.match(command?.canonical_payload_json ?? "", /still waiting for payment/);
    } finally {
      await close(server);
    }
  });
});

test("seller customer follow-up queues Meta delivery without a direct provider call", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);
    const checkout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090001111",
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      paymentMethod: "bank_transfer",
    });
    const buyer = await findUserByPhoneNumber(db, "+2348090001111");
    assert.ok(buyer);

    const env: RuntimeEnv = {
      ...testEnv,
      MOCK_WHATSAPP_PROVIDER: false,
      META_APP_SECRET: "meta-app-secret",
      META_WHATSAPP_ACCESS_TOKEN: "meta-token",
      META_WHATSAPP_BUSINESS_ACCOUNT_ID: "business-account",
      META_WHATSAPP_PHONE_NUMBER_ID: "phone-number",
      META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-token",
    };
    const server = createAppServer({ db, env });
    const originalFetch = globalThis.fetch;
    const metaMessages: unknown[] = [];

    try {
      globalThis.fetch = (async (url, init) => {
        if (String(url).startsWith("https://graph.facebook.com/")) {
          metaMessages.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ messages: [{ id: `wamid.followup.${metaMessages.length}` }] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        return originalFetch(url, init);
      }) as typeof fetch;

      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const csrfToken = await csrfTokenForPath(baseUrl, "/seller/customers", cookie);
      const sendResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({ buyerId: buyer.id, csrfToken, template: "payment_reminder" }),
        redirect: "manual",
      });
      const command = await db.queryOne<{ provider: string; status: string; canonical_payload_json: string }>("SELECT provider, status, canonical_payload_json FROM outbox_commands WHERE aggregate_type = 'seller_customer'");

      assert.equal(sendResponse.status, 303);
      assert.equal(sendResponse.headers.get("location"), "/seller/customers");
      assert.equal(metaMessages.length, 1);
      assert.equal(command?.provider, "meta");
      assert.equal(command?.status, "pending");
      assert.match(command?.canonical_payload_json ?? "", new RegExp(checkout.order.orderNumber));
      assert.match(command?.canonical_payload_json ?? "", /still waiting for payment/);
    } finally {
      globalThis.fetch = originalFetch;
      await close(server);
    }
  });
});

test("admin dashboard claim flow sends a step-up link and searches core records", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const admin = await createUser(db, {
      phoneNumber: "+2348077770000",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);
    const checkout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090001111",
      line1: "4 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      paymentMethod: "bank_transfer",
    });
    await processPaymentWebhook(db, {
      payload: {
        eventId: `admin-payment-${checkout.order.id}`,
        providerReference: checkout.payment.providerReference,
        status: "confirmed",
        confirmedAt: "2026-07-05T10:00:00.000Z",
      },
    });
    const shipment = await createShipment(db, {
      orderId: checkout.order.id,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: checkout.deliveryAddressId,
      actor: { actorType: "admin", actorId: admin.id },
    });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const claimResponse = await fetch(`${baseUrl}/admin/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: "0807 777 0000" }),
      });
      const claimBody = await claimResponse.text();

      assert.equal(claimResponse.status, 202);
      assert.match(claimBody, /Step-up link sent/);

      const cookie = await adminCookieFor(db, baseUrl);
      const response = await fetch(`${baseUrl}/admin?q=${encodeURIComponent(checkout.order.orderNumber)}`, {
        headers: { cookie },
      });
      const body = await response.text();

      assert.equal(response.status, 200);
      assert.match(body, /Operations admin/);
      assert.match(body, /Ada Beauty Store/);
      assert.match(body, new RegExp(checkout.order.orderNumber));
      assert.match(body, new RegExp(checkout.payment.neoReference));
      assert.match(body, new RegExp(shipment.trackingNumber));
    } finally {
      await close(server);
    }
  });
});

test("admin verification queue approves merchants with notes and WhatsApp notification", async () => {
  await withWebDbAsync(async (db) => {
    const owner = await createUser(db, {
      phoneNumber: "+2348081112222",
      roles: ["buyer", "merchant_owner"],
      name: "Tola Seller",
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Tola Fabrics",
      category: "fashion",
      whatsappNumber: owner.phoneNumber,
      verificationStatus: "pending",
      kycLevel: "basic",
      status: "active",
    });
    await createStore(db, {
      merchantId: merchant.id,
      name: "Tola Fabrics",
      slug: "tola-fabrics",
      status: "active",
    });
    const admin = await createUser(db, {
      phoneNumber: "+2348077770001",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const claimResponse = await fetch(`${baseUrl}/admin/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: admin.phoneNumber }),
      });
      assert.equal(claimResponse.status, 202);

      const cookie = await adminCookieFor(db, baseUrl);
      const queueResponse = await fetch(`${baseUrl}/admin/verification`, { headers: { cookie } });
      const queueBody = await queueResponse.text();

      assert.equal(queueResponse.status, 200);
      assert.match(queueBody, /Merchant verification queue/);
      assert.match(queueBody, /Tola Fabrics/);
      const csrfToken = extractCsrfToken(queueBody);

      const decisionResponse = await fetch(`${baseUrl}/admin/verification`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          decision: "approve",
          merchantId: merchant.id,
          note: "Bank name matches seller profile.",
        }),
        redirect: "manual",
      });
      const logs = await auditLogsForEntity(db, "merchant", merchant.id);
      const outbound = await db.queryOne<{ body: string }>("SELECT body FROM message_events WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1");

      assert.equal(decisionResponse.status, 303);
      assert.equal(decisionResponse.headers.get("location"), "/admin/verification");
      assert.equal((await getMerchant(db, merchant.id)).verificationStatus, "verified");
      assert.match(logs.at(-1)?.after_snapshot ?? "", /Bank name matches seller profile/);
      assert.match(outbound?.body ?? "", /Tola Fabrics is now verified/);
      assert.match(outbound?.body ?? "", /Bank name matches seller profile/);
    } finally {
      await close(server);
    }
  });
});

test("ops admins queue approved refunds through the protected adjustment outbox", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    await requestOrderRefundByBuyer(db, { orderId: checkout.order.id, buyerId: checkout.buyer.id, expectedOrderStatus: "paid",
      expectedPaymentId: checkout.payment.id, expectedPaymentStatus: "confirmed", reason: "Buyer requested a refund" });
    const admin = await createUser(db, { phoneNumber: "+2348077770301", roles: ["ops_admin"], name: "Refund Operator" });
    const provider: PaymentProvider = {
      ...mockPaymentProvider,
      getRefundBalance(currency) { return { currency, available: 100_000_000, observedAt: new Date().toISOString() }; },
      createRefund(request) { return { providerReference: `web-refund-${request.idempotencyKey}`, status: "pending", rawPayload: { accepted: true } }; },
    };
    const server = createAppServer({ db, env: { ...testEnv, PAYMENT_REFUNDS_ENABLED: true }, paymentProvider: provider });
    try {
      const baseUrl = await listen(server);
      const claim = await fetch(`${baseUrl}/admin/claim`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phoneNumber: admin.phoneNumber }) });
      assert.equal(claim.status, 202);
      const cookie = await adminCookieFor(db, baseUrl);
      const page = await fetch(`${baseUrl}/admin/payment-adjustments`, { headers: { cookie } });
      const body = await page.text();
      assert.equal(page.status, 200);
      assert.match(body, /Refunds and chargebacks/);
      assert.match(body, /Queue an approved refund/);
      const csrfToken = extractCsrfToken(body);
      const blocked = await fetch(`${baseUrl}/admin/payment-adjustments`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ paymentId: checkout.payment.id, reason: "Approved by operations" }), redirect: "manual" });
      assert.equal(blocked.status, 403);
      const queued = await fetch(`${baseUrl}/admin/payment-adjustments`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, paymentId: checkout.payment.id, reason: "Approved by operations" }), redirect: "manual" });
      assert.equal(queued.status, 303);
      assert.equal(queued.headers.get("location"), "/admin/payment-adjustments");
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM payment_adjustment_attempts WHERE payment_id = $1", [checkout.payment.id]))?.status, "queued");
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM outbox_commands WHERE command_type = 'payment_refund' AND aggregate_id = $1", [checkout.payment.id]))?.status, "pending");
      const sellerCookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const sellerPage = await fetch(`${baseUrl}/seller/payouts`, { headers: { cookie: sellerCookie } });
      assert.match(await sellerPage.text(), /Order has a dispute or refund review/);
    } finally {
      await close(server);
    }
  });
});

test("admin payment reconciliation confirms failed payments with a required reason", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const admin = await createUser(db, {
      phoneNumber: "+2348077770002",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);
    const checkout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090002222",
      line1: "8 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      paymentMethod: "bank_transfer",
    });

    await processPaymentWebhook(db, {
      payload: {
        eventId: `admin-payment-failed-${checkout.order.id}`,
        providerReference: checkout.payment.providerReference,
        status: "failed",
      },
    });

    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const claimResponse = await fetch(`${baseUrl}/admin/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: admin.phoneNumber }),
      });
      assert.equal(claimResponse.status, 202);

      const cookie = await adminCookieFor(db, baseUrl);
      const queueResponse = await fetch(`${baseUrl}/admin/reconciliation`, { headers: { cookie } });
      const queueBody = await queueResponse.text();

      assert.equal(queueResponse.status, 200);
      assert.match(queueBody, /Payment reconciliation/);
      assert.match(queueBody, new RegExp(checkout.payment.neoReference));
      assert.match(queueBody, /Mark confirmed/);
      const csrfToken = extractCsrfToken(queueBody);

      const decisionResponse = await fetch(`${baseUrl}/admin/reconciliation`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          decision: "confirm",
          paymentId: checkout.payment.id,
          reason: "Provider dashboard shows late successful settlement.",
        }),
        redirect: "manual",
      });
      const logs = await auditLogsForEntity(db, "payment", checkout.payment.id);

      assert.equal(decisionResponse.status, 303);
      assert.equal(decisionResponse.headers.get("location"), "/admin/reconciliation");
      assert.equal((await paymentForOrder(db, checkout.order.id))?.status, "confirmed");
      assert.equal((await getOrder(db, checkout.order.id)).status, "paid");
      assert.equal(logs.at(-1)?.action, "payment.reconciled_by_admin");
      assert.match(logs.at(-1)?.after_snapshot ?? "", /late successful settlement/);
    } finally {
      await close(server);
    }
  });
});

test("admin payment reconciliation reviews buyer receipt proof", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const admin = await createUser(db, {
      phoneNumber: "+2348077770012",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(productPage);
    const checkout = await submitCheckout(db, productPage, {
      buyerName: "Ada Buyer",
      phoneNumber: "+2348090003333",
      line1: "12 Buyer Street",
      city: "Yaba",
      state: "Lagos",
      paymentMethod: "bank_transfer",
    });
    const receiptPath = await createPrivateUploadPath(db, testEnv, {
      orderId: checkout.order.id,
      ownerUserId: checkout.buyer.id,
      purpose: "payment_receipt",
    });
    const receipt = await submitPaymentReceipt(db, {
      buyerId: checkout.buyer.id,
      paymentId: checkout.payment.id,
      receiptUrl: receiptPath,
    });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const claimResponse = await fetch(`${baseUrl}/admin/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: admin.phoneNumber }),
      });
      assert.equal(claimResponse.status, 202);

      const cookie = await adminCookieFor(db, baseUrl);
      const queueResponse = await fetch(`${baseUrl}/admin/reconciliation`, { headers: { cookie } });
      const queueBody = await queueResponse.text();

      assert.equal(queueResponse.status, 200);
      assert.match(queueBody, /Confirm receipt/);
      assert.match(queueBody, /Open uploaded proof/);
      const csrfToken = extractCsrfToken(queueBody);

      const decisionResponse = await fetch(`${baseUrl}/admin/reconciliation`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          decision: "confirm_receipt",
          receiptId: receipt.id,
          reason: "Bank statement matches the Neo reference.",
        }),
        redirect: "manual",
      });
      const reviewed = await latestPaymentReceiptForPayment(db, checkout.payment.id);
      const paymentLogs = await auditLogsForEntity(db, "payment", checkout.payment.id);

      assert.equal(decisionResponse.status, 303);
      assert.equal(decisionResponse.headers.get("location"), "/admin/reconciliation");
      assert.equal(reviewed?.status, "confirmed");
      assert.equal((await paymentForOrder(db, checkout.order.id))?.status, "confirmed");
      assert.equal((await getOrder(db, checkout.order.id)).status, "paid");
      assert.equal(paymentLogs.at(-1)?.action, "payment.reconciled_by_admin");
    } finally {
      await close(server);
    }
  });
});

test("admin dispute centre resolves cases and notifies buyer and seller", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    const disputePage = await getOrderDisputePage(db, checkout.order.orderNumber);
    assert.ok(disputePage);
    const evidencePath = await createPrivateUploadPath(db, testEnv, {
      orderId: checkout.order.id,
      ownerUserId: checkout.buyer.id,
      purpose: "dispute_evidence",
      fileName: "wrong-shade.png",
    });
    const returnCase = await submitOrderDispute(db, disputePage, {
      buyerPhoneNumber: "+2348090001111",
      type: "wrong_item",
      buyerClaim: "I received a different shade from what I ordered.",
      evidenceUrls: [evidencePath],
    });
    const admin = await createUser(db, {
      phoneNumber: "+2348077770003",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const claimResponse = await fetch(`${baseUrl}/admin/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: admin.phoneNumber }),
      });
      assert.equal(claimResponse.status, 202);

      const cookie = await adminCookieFor(db, baseUrl);
      const queueResponse = await fetch(`${baseUrl}/admin/disputes`, { headers: { cookie } });
      const queueBody = await queueResponse.text();

      assert.equal(queueResponse.status, 200);
      assert.match(queueBody, /Dispute centre/);
      assert.match(queueBody, /Evidence 1/);
      assert.match(queueBody, /Ask seller/);
      const csrfToken = extractCsrfToken(queueBody);

      const decisionResponse = await fetch(`${baseUrl}/admin/disputes`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrfToken,
          merchantResponse: "Seller confirmed the wrong shade was packed.",
          resolution: "Approve replacement and ask seller to dispatch the correct item.",
          returnCaseId: returnCase.id,
          status: "approved",
        }),
        redirect: "manual",
      });
      const updated = await db.queryOne<{
        merchant_response: string;
        resolution: string;
        status: string;
      }>("SELECT status, merchant_response, resolution FROM return_cases WHERE id = $1", [returnCase.id]);
      assert.ok(updated);
      const logs = await auditLogsForEntity(db, "return_case", returnCase.id);
      const outbound = await db.query<{ body: string }>("SELECT body FROM message_events WHERE direction = 'outbound' AND body LIKE '%Approve replacement%' ORDER BY created_at ASC, id ASC");

      assert.equal(decisionResponse.status, 303);
      assert.equal(decisionResponse.headers.get("location"), "/admin/disputes");
      assert.equal(updated.status, "approved");
      assert.match(updated.merchant_response, /wrong shade/);
      assert.match(updated.resolution, /Approve replacement/);
      assert.equal(logs.at(-1)?.action, "return_case.status_changed");
      assert.equal(outbound.length, 2);
      assert.match(outbound[0]?.body ?? "", /Case DP-/);
      assert.match(outbound[1]?.body ?? "", /Case DP-/);
    } finally {
      await close(server);
    }
  });
});

test("admin risk holds page shows flagged merchants and held payout state", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);
    await updateMerchantVerificationStatus(db, merchant.id, "pending", { actorType: "admin", actorId: "risk-admin-test" }, "KYC review pending.");
    const shipment = await createShipment(db, {
      orderId: checkout.order.id,
      pickupAddressId: fixture.pickupAddressId,
      deliveryAddressId: checkout.deliveryAddressId,
      actor: { actorType: "admin", actorId: "risk-admin-test" },
    });
    await processTrackingWebhook(db, {
      payload: {
        eventId: "admin-risk-delivered-1",
        trackingNumber: shipment.trackingNumber,
        status: "delivered",
        description: "Delivered to buyer",
      },
    });
    const admin = await createUser(db, {
      phoneNumber: "+2348077770004",
      roles: ["ops_admin"],
      name: "Ops Admin",
    });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const claimResponse = await fetch(`${baseUrl}/admin/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: admin.phoneNumber }),
      });
      assert.equal(claimResponse.status, 202);

      const cookie = await adminCookieFor(db, baseUrl);
      const response = await fetch(`${baseUrl}/admin/risk`, { headers: { cookie } });
      const body = await response.text();
      const payout = (await getSellerPayoutsPage(db, { merchant: await getMerchant(db, merchant.id), user: owner })).ledger.items[0]?.payout;

      assert.equal(response.status, 200);
      assert.equal(payout?.status, "held");
      assert.match(body, /Risk holds/);
      assert.match(body, /Ada Beauty Store/);
      assert.match(body, /Merchant not verified/);
      assert.match(body, /Payouts held/);
    } finally {
      await close(server);
    }
  });
});

test("ops admins review privacy requests with CSRF and an audit trail", async () => {
  await withWebDbAsync(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348090004444", roles: ["buyer"], name: "Privacy Buyer" });
    const opened = (await createPrivacyDeletionRequest(db, { userId: buyer.id, phoneNumber: buyer.phoneNumber })).request;
    const admin = await createUser(db, { phoneNumber: "+2348077770005", roles: ["ops_admin"], name: "Privacy Ops" });
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const claim = await fetch(`${baseUrl}/admin/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: admin.phoneNumber }),
      });
      assert.equal(claim.status, 202);

      const cookie = await adminCookieFor(db, baseUrl);
      const queue = await fetch(`${baseUrl}/admin/privacy`, { headers: { cookie } });
      const queueBody = await queue.text();
      const csrfToken = extractCsrfToken(queueBody);

      assert.equal(queue.status, 200);
      assert.match(queueBody, /Privacy requests/);
      assert.match(queueBody, new RegExp(opened.confirmationCode));
      assert.match(queueBody, new RegExp(buyer.phoneNumber.replace("+", "\\+")));

      const completed = await fetch(`${baseUrl}/admin/privacy`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, requestId: opened.id, status: "completed", notes: "Identity verified; eligible profile data deleted; payment audit retained." }),
        redirect: "manual",
      });
      const stored = await privacyDeletionRequestForPhone(db, buyer.phoneNumber);
      const audits = await auditLogsForEntity(db, "privacy_request", opened.id);

      assert.equal(completed.status, 303);
      assert.equal(completed.headers.get("location"), "/admin/privacy");
      assert.equal(stored?.status, "completed");
      assert.match(stored?.resolutionNotes ?? "", /Identity verified/);
      assert.deepEqual(audits.map((audit) => audit.action), ["privacy_request.opened", "privacy_request.completed"]);
    } finally {
      await close(server);
    }
  });
});

test("admin verification queue rejects unauthenticated decisions", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/admin/verification`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ decision: "reject", merchantId: "merchant-1" }),
      });
      const body = await response.text();

      assert.equal(response.status, 403);
      assert.match(body, /Step up as an admin/);
    } finally {
      await close(server);
    }
  });
});

test("operations admins inspect exact redacted conversation shadow traces", async () => {
  await withWebDbAsync(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348085554401", roles: ["buyer"], name: "Trace Buyer" });
    const opsAdmin = await createUser(db, { phoneNumber: "+2348085554402", roles: ["ops_admin"], name: "Trace Ops" });
    const supportAdmin = await createUser(db, { phoneNumber: "+2348085554403", roles: ["support_admin"], name: "Trace Support" });
    const now = "2026-07-16T10:00:00.000Z";
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ('trace-session-1', 'whatsapp', $1, $2, 'buyer', 'buyer_discovery', 'recommendations_ready', '{}', $3, $3, $4, 1, 1, 'active')`,
      [buyer.id, buyer.phoneNumber, now, `whatsapp:${buyer.phoneNumber}`],
    );
    await db.execute(
      `INSERT INTO message_events (
        id, chat_session_id, provider, direction, provider_message_id, message_type, body, media_url,
        parsed_intent, ai_response_id, raw_payload, created_at
      ) VALUES ('trace-message-1', 'trace-session-1', 'mock', 'inbound', 'trace-provider-1', 'text',
        'Email me at buyer@example.com or call +2348085554401. OTP 123456.', NULL, 'buyer_discovery', NULL, '{}', $1)`,
      [now],
    );
    await db.execute(
      `INSERT INTO conversation_decisions (
        id, chat_session_id, message_event_id, planner, provider_response_id, primary_intent,
        confidence, intents_json, entities_json, proposed_state_changes_json, required_tools_json,
        missing_information_json, requires_confirmation, confirmation_provided, response_plan,
        previous_state_json, next_state_json, tool_results_json, failure_flags_json, created_at,
        response_composer_version, response_composition_json
      ) VALUES (
        'trace-decision-1', 'trace-session-1', 'trace-message-1', 'trace-planner', NULL, 'search_products',
        0.98, '[]', '{}', '[]', '["search_products"]', '[]', 0, 0, 'Show grounded results.',
        '{}', '{}', '{}', '[]', $1, 'neo-grounded-response-v4', $2
      )`,
      [now, JSON.stringify({
        version: "neo-grounded-response-v4",
        purpose: "catalogue_results",
        groundedFacts: [{
          source: "tool",
          sourceId: "search_products",
          kind: "catalogue_matches",
          value: { query: "composition@example.net +2348085554411 token abcdef123", count: 1 },
        }],
        recovery: "none",
        nextStep: "compare_and_select",
        surface: "option_list",
        body: "I found one option. Account: 0123456789.",
      })],
    );
    await db.execute(
      `INSERT INTO conversation_shadow_goals (
        id, chat_session_id, actor_user_id, goal_type, status, schema_version, checkpoint, blocker,
        resume_policy, parent_goal_id, source_message_event_id, last_message_event_id,
        created_at, updated_at, completed_at, expires_at
      ) VALUES ('trace-goal-1', 'trace-session-1', $1, 'buyer_commerce', 'active',
        'neo-conversation-shadow-v1', 'awaiting_selection', NULL, 'resume_latest_active_goal', NULL,
        'trace-message-1', 'trace-message-1', $2, $2, NULL, NULL)`,
      [buyer.id, now],
    );
    await db.execute(
      `INSERT INTO conversation_goal_constraints (
        id, shadow_goal_id, chat_session_id, constraint_kind, normalized_value_json, provenance,
        confidence, lifecycle, persistence_scope, schema_version, source_message_event_id,
        last_observed_message_event_id, source_tool_run_id, created_at, updated_at, ended_at
      ) VALUES ('trace-constraint-1', 'trace-goal-1', 'trace-session-1', 'product_query', '"loafers"',
        'explicit_user', 0.98, 'active', 'current_goal', 'neo-conversation-shadow-v1',
        'trace-message-1', 'trace-message-1', NULL, $1, $1, NULL)`,
      [now],
    );

    const unauthenticated = await webResponseForRequest(db, testEnv, "GET", "/admin/conversation-traces?sessionId=trace-session-1");
    assert.equal(unauthenticated?.status, 200);
    assert.match(String(unauthenticated?.body), /Step up to admin access/);

    const supportSession = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, supportAdmin.phoneNumber)).token);
    const supportCookie = adminSessionCookie(supportSession, testEnv.AUTH_SESSION_SECRET!);
    const forbidden = await webResponseForRequest(db, testEnv, "GET", "/admin/conversation-traces?sessionId=trace-session-1", undefined, { cookie: supportCookie });
    assert.equal(forbidden?.status, 403);

    const opsSession = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, opsAdmin.phoneNumber)).token);
    const opsCookie = adminSessionCookie(opsSession, testEnv.AUTH_SESSION_SECRET!);
    const response = await webResponseForRequest(db, testEnv, "GET", "/admin/conversation-traces?sessionId=trace-session-1", undefined, { cookie: opsCookie });
    const body = String(response?.body ?? "");
    assert.equal(response?.status, 200);
    assert.match(body, /Conversation traces/);
    assert.match(body, /neo-conversation-shadow-v1/);
    assert.match(body, /Response compositions/);
    assert.match(body, /neo-grounded-response-v4/);
    assert.match(body, /\*\*\*4401/);
    assert.match(body, /\[redacted-email\]/);
    assert.match(body, /\[redacted-phone\]/);
    assert.match(body, /\[redacted-secret\]/);
    assert.match(body, /\[redacted-account\]/);
    assert.doesNotMatch(body, /buyer@example\.com|composition@example\.net|\+2348085554401|\+2348085554411|OTP 123456|abcdef123|0123456789/);
    assert.match(body, /&quot;status&quot;: &quot;ok&quot;/);

    const forbiddenQuality = await webResponseForRequest(db, testEnv, "GET", "/admin/conversation-quality", undefined, { cookie: supportCookie });
    assert.equal(forbiddenQuality?.status, 403);
    const quality = await webResponseForRequest(db, testEnv, "GET", "/admin/conversation-quality", undefined, { cookie: opsCookie });
    assert.equal(quality?.status, 200);
    assert.match(String(quality?.body), /Conversation quality/);
    assert.match(String(quality?.body), /Read-only dashboard/);
    assert.match(String(quality?.body), /Handoff Sla Overdue/);
  });
});

test("support admins claim paused conversations and explicitly resume automation through the protected queue", async () => {
  await withWebDbAsync(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348082223301", roles: ["buyer"], name: "Support Buyer" });
    const admin = await createUser(db, { phoneNumber: "+2348082223302", roles: ["support_admin"], name: "Support Admin" });
    const now = "2026-07-15T09:00:00.000Z";
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ('web-support-session', 'whatsapp', $1, $2, 'buyer', 'order_tracking', 'order_tracking_needs_reference', '{}', $3, $4, $5, 2, 1, 'active')`,
      [buyer.id, buyer.phoneNumber, now, now, `whatsapp:${buyer.phoneNumber}`],
    );
    await db.execute(
      `INSERT INTO message_events (
        id, chat_session_id, provider, direction, provider_message_id, message_type, body, media_url,
        parsed_intent, ai_response_id, raw_payload, created_at
      ) VALUES ('web-support-message', 'web-support-session', 'mock', 'inbound', 'web-support-provider-message', 'text', 'I need a human', NULL, 'unknown', NULL, '{}', $1)`,
      [now],
    );
    const opened = await openSupportCase(db, {
      chatSessionId: "web-support-session",
      requesterUserId: buyer.id,
      reason: "User requested a human support agent",
      messageEventId: "web-support-message",
      now,
    });
    const adminSession = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, admin.phoneNumber)).token);
    const cookie = adminSessionCookie(adminSession, testEnv.AUTH_SESSION_SECRET!);

    const queue = await webResponseForRequest(db, testEnv, "GET", "/admin/support", undefined, { cookie });
    const queueBody = String(queue?.body ?? "");
    const csrfToken = extractCsrfToken(queueBody);
    assert.equal(queue?.status, 200);
    assert.match(queueBody, /Conversation handoff queue/);
    assert.match(queueBody, new RegExp(opened.supportCase.reference));
    assert.match(queueBody, /I need a human/);

    const missingCsrf = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/admin/support",
      new URLSearchParams({ intent: "assign", supportCaseId: opened.supportCase.id }).toString(),
      { cookie },
    );
    assert.equal(missingCsrf?.status, 403);

    const assigned = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/admin/support",
      new URLSearchParams({ csrfToken, intent: "assign", supportCaseId: opened.supportCase.id }).toString(),
      { cookie },
    );
    assert.equal(assigned?.status, 303);
    assert.equal(assigned?.headers?.Location, "/admin/support");
    assert.equal((await getSupportCase(db, opened.supportCase.id)).assignedAdminUserId, admin.id);

    const resumed = await webResponseForRequest(
      db,
      testEnv,
      "POST",
      "/admin/support",
      new URLSearchParams({ csrfToken, intent: "resume", supportCaseId: opened.supportCase.id, notes: "Reviewed the order question and confirmed automation can continue." }).toString(),
      { cookie },
    );
    assert.equal(resumed?.status, 303);
    assert.equal((await getSupportCase(db, opened.supportCase.id)).status, "closed");
    assert.equal((await db.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = 'web-support-session'"))?.automation_status, "active");
  });
});

test("admin dispute centre rejects unauthenticated decisions", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/admin/disputes`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ returnCaseId: "case-1", status: "approved", resolution: "Approve replacement." }),
      });
      const body = await response.text();

      assert.equal(response.status, 403);
      assert.match(body, /Step up as an admin/);
    } finally {
      await close(server);
    }
  });
});

test("admin claim rejects phones without an admin role", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/admin/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: fixture.sellerPhone }),
      });
      const body = await response.text();

      assert.equal(response.status, 400);
      assert.match(body, /No admin user is linked/);
    } finally {
      await close(server);
    }
  });
});

test("seller catalogue POST requires a seller session", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ intent: "create_draft" }),
      });
      const body = await response.text();

      assert.equal(response.status, 403);
      assert.match(body, /Sign in as a seller/);
    } finally {
      await close(server);
    }
  });
});

test("seller dashboard claim rejects phones without a merchant", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/seller/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          phoneNumber: "+2348000000000",
        }),
      });
      const body = await response.text();

      assert.equal(response.status, 400);
      assert.match(body, /No seller merchant is linked/);
    } finally {
      await close(server);
    }
  });
});

test("WhatsApp webhook verification returns the Meta challenge", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({ db, env: { ...testEnv, META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-me" } });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=neo-challenge`);
      const body = await response.text();

      assert.equal(response.status, 200);
      assert.equal(body, "neo-challenge");
    } finally {
      await close(server);
    }
  });
});

test("WhatsApp Flow endpoint remains available for Meta health checks while buyer entry is disabled", async () => {
  await withWebDbAsync(async (db) => {
    const appSecret = "meta-flow-health-secret";
    const rawBody = "{}";
    const server = createAppServer({
      db,
      env: {
        ...testEnv,
        WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED: false,
        META_WHATSAPP_FLOW_PRIVATE_KEY: "configured-for-endpoint-health",
        META_APP_SECRET: appSecret,
      },
    });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/webhooks/whatsapp/flows`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`,
        },
        body: rawBody,
      });

      assert.equal(response.status, 400);
      assert.equal(await response.text(), "");
    } finally {
      await close(server);
    }
  });
});

test("signed Meta status callbacks are acknowledged without creating chat messages", async () => {
  await withWebDbAsync(async (db) => {
    const secret = "meta-status-secret";
    const provider = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "test-token", phoneNumberId: "test-phone-id" });
    const server = createAppServer({ db, env: testEnv, whatsappProvider: provider });
    const rawBody = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "waba-1", changes: [{ field: "messages", value: { statuses: [{ id: "wamid.sent-1", status: "delivered" }] } }] }],
    });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/webhooks/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
        },
        body: rawBody,
      });

      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, ignored: true });
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count, 0);
    } finally {
      await close(server);
    }
  });
});

test("Kwik webhook verifies signature and processes duplicate tracking events once", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const secret = "kwik-webhook-test";
    const provider: LogisticsProvider = {
      name: "kwik",
      quoteShipment: (request) => ({ providerReference: "kwik-quote", fee: 250_000, currency: request.currency, promisedDeliveryWindow: "Today" }),
      createShipment: (request) => ({ providerReference: "kwik-job", trackingNumber: checkout.order.orderNumber, status: "booked", quotedFee: request.quote.fee, promisedDeliveryWindow: request.quote.promisedDeliveryWindow }),
      verifyWebhook: (rawBody, signature) => signature === createHmac("sha256", secret).update(rawBody).digest("hex"),
      parseTrackingWebhook: (payload) => { const body = payload as { id: string; trackingNumber: string; status: "in_transit" }; return { eventId: body.id, trackingNumber: body.trackingNumber, status: body.status, description: "Out for delivery", rawPayload: payload }; },
    };
    const shipment = await createShipment(db, { orderId: checkout.order.id, pickupAddressId: fixture.pickupAddressId, deliveryAddressId: checkout.deliveryAddressId, provider, actor: { actorType: "user", actorId: fixture.ownerId } });
    const server = createAppServer({ db, env: testEnv, logisticsProvider: provider });
    try {
      const baseUrl = await listen(server);
      const rawBody = JSON.stringify({ id: "kwik-event-1", trackingNumber: shipment.trackingNumber, status: "in_transit" });
      const signature = createHmac("sha256", secret).update(rawBody).digest("hex");
      const invalid = await fetch(`${baseUrl}/webhooks/kwik`, { method: "POST", headers: { "content-type": "application/json", "x-kwik-signature": "invalid" }, body: rawBody });
      assert.equal(invalid.status, 401);
      const first = await fetch(`${baseUrl}/webhooks/kwik`, { method: "POST", headers: { "content-type": "application/json", "x-kwik-signature": signature }, body: rawBody });
      const duplicate = await fetch(`${baseUrl}/webhooks/kwik`, { method: "POST", headers: { "content-type": "application/json", "x-kwik-signature": signature }, body: rawBody });
      assert.equal(first.status, 200);
      assert.equal((await first.json() as { duplicate: boolean }).duplicate, false);
      assert.equal((await duplicate.json() as { duplicate: boolean }).duplicate, true);
      await waitUntil(async () => (await shipmentForOrder(db, checkout.order.id))?.status === "in_transit");
      assert.equal((await shipmentForOrder(db, checkout.order.id))?.status, "in_transit");
    } finally {
      await close(server);
    }
  });
});

test("Sendbox callback verifies its callback token and processes duplicate tracking events once", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const callbackToken = "sendbox-callback-token";
    const provider: LogisticsProvider = {
      name: "sendbox",
      quoteShipment: (request) => ({ providerReference: "sendbox-quote", fee: 250_000, currency: request.currency, promisedDeliveryWindow: "Tomorrow" }),
      createShipment: (request) => ({ providerReference: "sendbox-job", trackingNumber: "SBX-TRACK-WEB", status: "booked", quotedFee: request.quote.fee, promisedDeliveryWindow: request.quote.promisedDeliveryWindow }),
      verifyWebhook: (_rawBody, signature) => signature === callbackToken,
      parseTrackingWebhook: (payload) => { const body = payload as { event_id: string; tracking_code: string; status_code: "in_transit" }; return { eventId: body.event_id, trackingNumber: body.tracking_code, status: body.status_code, description: "In transit", rawPayload: payload }; },
    };
    await db.execute("UPDATE product_variants SET weight_kg = 2 WHERE id = $1", [checkout.order.items[0]!.productVariantId]);
    const shipment = await createShipment(db, { orderId: checkout.order.id, pickupAddressId: fixture.pickupAddressId, deliveryAddressId: checkout.deliveryAddressId, provider, actor: { actorType: "user", actorId: fixture.ownerId } });
    const server = createAppServer({ db, env: testEnv, logisticsProvider: provider });
    try {
      const baseUrl = await listen(server);
      const rawBody = JSON.stringify({ event_id: "sendbox-event-1", tracking_code: shipment.trackingNumber, status_code: "in_transit" });
      const invalid = await fetch(`${baseUrl}/webhooks/sendbox?token=invalid`, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody });
      assert.equal(invalid.status, 401);
      const first = await fetch(`${baseUrl}/webhooks/sendbox?token=${callbackToken}`, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody });
      const duplicate = await fetch(`${baseUrl}/webhooks/sendbox?token=${callbackToken}`, { method: "POST", headers: { "content-type": "application/json" }, body: rawBody });
      assert.equal(first.status, 200);
      assert.equal((await first.json() as { duplicate: boolean }).duplicate, false);
      assert.equal((await duplicate.json() as { duplicate: boolean }).duplicate, true);
      await waitUntil(async () => (await shipmentForOrder(db, checkout.order.id))?.status === "in_transit");
      assert.equal((await shipmentForOrder(db, checkout.order.id))?.status, "in_transit");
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
  AUTH_SESSION_SECRET: "test-session-secret",
};

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const PDF_BYTES = Buffer.from("%PDF-1.4\n", "ascii");

function receiptProofForm(csrfToken?: string): FormData {
  const form = new FormData();
  if (csrfToken) form.set("csrfToken", csrfToken);
  form.set("receiptFile", new Blob([PDF_BYTES], { type: "application/pdf" }), "receipt.pdf");
  return form;
}

function disputeEvidenceForm(input: { buyerClaim: string; buyerPhoneNumber: string; issueType: string }): FormData {
  const form = new FormData();
  form.set("buyerPhoneNumber", input.buyerPhoneNumber);
  form.set("issueType", input.issueType);
  form.set("buyerClaim", input.buyerClaim);
  form.set("evidenceFile", new Blob([PNG_BYTES], { type: "image/png" }), "evidence.png");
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

  const hidden = await createProduct(db, {
    storeId: store.id,
    title: "Hidden Wig",
    category: "beauty",
    basePrice: 20_000_00,
  });
  await createProductVariant(db, {
    productId: hidden.id,
    sku: `HIDDEN-${hidden.id.slice(0, 8)}`,
    name: "Default",
    price: 20_000_00,
    initialStock: 4,
  });
  await hideProduct(db, hidden.id);

  const soldOut = await createProduct(db, {
    storeId: store.id,
    title: "Sold Out Wig",
    category: "beauty",
    basePrice: 15_000_00,
    status: "published",
  });
  await createProductVariant(db, {
    productId: soldOut.id,
    sku: `SOLD-${soldOut.id.slice(0, 8)}`,
    name: "Default",
    price: 15_000_00,
    initialStock: 0,
  });

  return {
    ownerId: owner.id,
    merchantId: merchant.id,
    sellerPhone: owner.phoneNumber,
    storeId: store.id,
    storeSlug: store.slug,
    productId: product.id,
    pickupAddressId: pickupAddress.id,
    hiddenProductId: hidden.id,
    soldOutProductId: soldOut.id,
  };
}

async function createOtherSellerFixture(db: AppDatabase) {
  const owner = await createUser(db, {
    phoneNumber: "+2348022223333",
    roles: ["merchant_owner"],
    name: "Bola Seller",
  });
  const merchant = await createMerchant(db, {
    ownerUserId: owner.id,
    businessName: "Bola Gadgets",
    category: "electronics",
    whatsappNumber: owner.phoneNumber,
    verificationStatus: "verified",
    kycLevel: "basic",
    status: "active",
  });

  await createStore(db, {
    merchantId: merchant.id,
    name: "Bola Gadgets",
    slug: `bola-gadgets-${merchant.id.slice(0, 8)}`,
    status: "active",
  });
}

async function createPaidCheckoutFixture(db: AppDatabase) {
  const fixture = await createStoreFixture(db);
  const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
  assert.ok(productPage);
  const checkout = await submitCheckout(db, productPage, {
    buyerName: "Ada Buyer",
    phoneNumber: "+2348090001111",
    line1: "4 Buyer Street",
    city: "Yaba",
    state: "Lagos",
    paymentMethod: "bank_transfer",
  });

  await processPaymentWebhook(db, {
    payload: {
      eventId: `dispute-payment-${checkout.order.id}`,
      providerReference: checkout.payment.providerReference,
      status: "confirmed",
      confirmedAt: "2026-07-05T10:00:00.000Z",
    },
  });

  return { fixture, checkout };
}

async function createDeliveredCheckoutFixture(db: AppDatabase) {
  const { fixture, checkout } = await createPaidCheckoutFixture(db);
  const shipment = await createShipment(db, {
    orderId: checkout.order.id,
    pickupAddressId: fixture.pickupAddressId,
    deliveryAddressId: checkout.deliveryAddressId,
    actor: { actorType: "admin", actorId: "review-test" },
  });

  await processTrackingWebhook(db, {
    payload: {
      eventId: `review-delivered-${checkout.order.id}`,
      trackingNumber: shipment.trackingNumber,
      status: "delivered",
      description: "Delivered to buyer",
    },
  });

  return { fixture, checkout: { ...checkout, order: await getOrder(db, checkout.order.id) }, shipment };
}

async function createPaidCheckoutForFixture(db: AppDatabase, fixture: Awaited<ReturnType<typeof createStoreFixture>>, phoneNumber: string, eventSuffix: string) {
  const productPage = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
  assert.ok(productPage);
  const checkout = await submitCheckout(db, productPage, {
    buyerName: `Buyer ${eventSuffix}`,
    phoneNumber,
    line1: `${eventSuffix} Buyer Street`,
    city: "Yaba",
    state: "Lagos",
    paymentMethod: "bank_transfer",
  });

  await processPaymentWebhook(db, {
    payload: {
      eventId: `payout-payment-${eventSuffix}-${checkout.order.id}`,
      providerReference: checkout.payment.providerReference,
      status: "confirmed",
      confirmedAt: "2026-07-05T10:00:00.000Z",
    },
  });

  return checkout;
}

async function latestOrder(db: AppDatabase) {
  const row = await db.queryOne<{ id: string }>("SELECT id FROM orders ORDER BY created_at DESC, id DESC LIMIT 1");
  assert.ok(row);
  return await getOrder(db, row.id);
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

async function adminCookieFor(db: AppDatabase, baseUrl: string): Promise<string> {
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

async function withWebDb(fn: (db: AppDatabase) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-web-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withWebDbAsync(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-web-"));
  const db = openTestDatabase();

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for asynchronous worker state.");
    await new Promise((resolve) => setTimeout(resolve, 5));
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
