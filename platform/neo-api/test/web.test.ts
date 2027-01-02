import "./support/block-network";
import { createBuyerOrderAuthChallenge } from "../src/commerce/buyer-auth";
import { createCreatorAuthChallenge } from "../src/shared/creator-auth";
import { mkdtempSync, rmSync } from "node:fs";
import { createHmac, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGroupDeal } from "../src/commerce/group-deals";
import type { Server } from "node:http";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createProduct, createProductVariant, getProduct, getProductVariant, getPublicProductPage, getPublicStorefront, hideProduct, publishProduct } from "../src/commerce/catalog";
import {
  addressForUser,
  createAddress,
  createMerchant,
  createStore,
  createUser,
  findUserByPhoneNumber,
  getMerchant,
  getUser,
  merchantForOwner,
  updateMerchantVerificationStatus,
} from "../src/commerce/commerce";
import { createAffiliateCampaign, createAffiliateLink, attributionEventsForOrder } from "../src/commerce/affiliates";
import { createExternalCheckoutRoute, recordCommerceSupplySearch, type CommerceSupplyOffer } from "../src/commerce/commerce-supply";
import { createCreatorProfile } from "../src/commerce/creators";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import { canTransitionReturnCaseStatus, resolveReturnCase } from "../src/commerce/disputes";
import { readEnv, type RuntimeEnv } from "../src/shared/env";
import { reconcileFinancialPeriod } from "../src/shared/finance/reconciliation";
import { processPaymentAdjustmentEvent } from "../src/commerce/payment-adjustments";
import { latestPaymentReceiptForPayment, mockPaymentProvider, paymentForOrder, processPaymentWebhook, processPaymentWebhookEvent, submitPaymentReceipt, type PaymentProvider } from "../src/shared/payments";
import { createMockPayoutProvider } from "../src/shared/payout-provider";
import { refreshPayoutVerification, reviewPayoutVerification, startPayoutVerification } from "../src/shared/payout-verification";
import { riskFlagsForMerchantContext } from "../src/shared/risk";
import { setBuyerNotificationConsent } from "../src/shared/saved-intents";
import { createSellerAuthChallenge, sellerVerifyPath } from "../src/commerce/seller-auth";
import { renderDataDeletionPage, renderPrivacyPolicyPage, renderTermsPage } from "../src/shared/legal-pages";
import { createPrivacyDeletionRequest, privacyDeletionRequestForPhone } from "../src/shared/privacy";
import { createOrderReview, reviewForOrder } from "../src/commerce/reviews";
import { createMetaWhatsAppProvider, createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import type { SellerCatalogImportProvider } from "../src/commerce/seller-catalog-import";
import { createShipment, processTrackingWebhook, shipmentForOrder, type LogisticsProvider } from "../src/shared/shipments";
import { getSupportCase, openSupportCase } from "../src/shared/support";
import { findPrivateUpload, productImageIdFromPath } from "../src/shared/uploads";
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
  renderDocumentationHomePage,
  renderSellerCataloguePage,
  renderSellerDashboardPage,
  renderSellerOrderDetailPage,
  renderSellerOrdersPage,
  renderSellerPayoutsPage,
  renderSellerCustomersPage,
  renderStoreCataloguePage,
  sellerProductPublicationToken,
  sellerProductStockToken,
  sellerOrderAcceptanceToken,
  sellerOrderDispatchToken,
  submitSellerOrderAction,
  submitSellerCatalogueAction,
  submitCheckout,
  submitCheckoutForEnv,
  submitOrderDispute,
  webResponseForRequest,
} from "../src/entry/web";
import { getOrder, requestOrderRefundByBuyer, transitionOrderStatus } from "../src/commerce/orders";
import { createPrivateUploadPath } from "./helpers/private-upload";

test("routes parent, shop, Homes, legacy, app, API, and docs hosts by configured brand domain", async () => {
  await withWebDbAsync(async (db) => {
    const env: RuntimeEnv = {
      ...testEnv,
      APP_ENV: "production",
      PUBLIC_SITE_URL: "https://shop.withneo.app",
      APP_URL: "https://app.withneo.app",
      API_URL: "https://api.withneo.app",
      DOCS_URL: "https://docs.withneo.app",
      NEO_PARENT_SITE_URL: "https://withneo.app",
      NEO_COMMERCE_SITE_URL: "https://shop.withneo.app",
      NEO_HOMES_SITE_URL: "https://homes.withneo.app",
      NEO_LEGACY_COMMERCE_SITE_URL: "https://shopwithneo.com",
    };
    const server = createAppServer({ db, env });

    try {
      const baseUrl = await listen(server);
      const parentResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "withneo.app" } });
      const commerceResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "shop.withneo.app" }, redirect: "manual" });
      const homesResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "homes.withneo.app" }, redirect: "manual" });
      const retiredHomesResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "home.withneo.app" } });
      const legacyResponse = await fetch(`${baseUrl}/stores/example?ref=legacy`, { headers: { "x-forwarded-host": "shopwithneo.com" }, redirect: "manual" });
      const appResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "app.withneo.app" }, redirect: "manual" });
      const apiResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "api.withneo.app" } });
      const docsResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "docs.withneo.app" } });
      const docsArchitectureResponse = await fetch(`${baseUrl}/system-architecture`, { headers: { "x-forwarded-host": "docs.withneo.app" } });
      const docsApiReferenceResponse = await fetch(`${baseUrl}/api-reference`, { headers: { "x-forwarded-host": "docs.withneo.app" } });
      const docsOpenApiResponse = await fetch(`${baseUrl}/openapi.json`, { headers: { "x-forwarded-host": "docs.withneo.app" } });
      const docsSwaggerAssetResponse = await fetch(`${baseUrl}/assets/swagger-ui/swagger-ui.css`, { headers: { "x-forwarded-host": "docs.withneo.app" } });
      const docsLogoResponse = await fetch(`${baseUrl}/assets/brand/neo/neo-logo.png`, { headers: { "x-forwarded-host": "docs.withneo.app" } });

      assert.equal(parentResponse.status, 200);
      const parentHtml = await parentResponse.text();
      assert.match(parentHtml, /rel="canonical" href="https:\/\/withneo\.app"/);
      assert.match(parentHtml, /property="og:image" content="https:\/\/withneo\.app\/assets\/landing\/city\/og-neo-city\.jpg"/);
      assert.match(parentHtml, /You can’t message Neo from this page yet\./);
      assert.doesNotMatch(parentHtml, /wa\.me\/|__[A-Z_]+__/);
      for (const response of [commerceResponse, homesResponse]) {
        assert.equal(response.status, 302);
        assert.equal(response.headers.get("location"), "https://withneo.app");
      }
      assert.equal(await retiredHomesResponse.text(), parentHtml);
      assert.equal(legacyResponse.status, 308);
      assert.equal(legacyResponse.headers.get("location"), "https://shop.withneo.app/stores/example?ref=legacy");
      assert.equal(legacyResponse.headers.get("x-robots-tag"), "noindex");
      assert.equal(appResponse.status, 302);
      assert.equal(appResponse.headers.get("location"), "https://withneo.app");
      assert.equal(appResponse.headers.get("x-robots-tag"), "noindex, nofollow");
      assert.equal(apiResponse.status, 200);
      assert.equal(apiResponse.headers.get("x-robots-tag"), "noindex, nofollow");
      assert.deepEqual(await apiResponse.json(), {
        name: "Neo API",
        status: "ok",
        health: "https://api.withneo.app/health",
        ready: "https://api.withneo.app/ready",
        docs: "https://docs.withneo.app",
      });
      assert.equal(docsResponse.status, 200);
      assert.match(await docsResponse.text(), /Learn how Neo works/);
      assert.equal(docsArchitectureResponse.status, 200);
      assert.match(await docsArchitectureResponse.text(), /How Neo works behind the scenes/);
      assert.equal(docsApiReferenceResponse.status, 200);
      assert.match(await docsApiReferenceResponse.text(), /id="swagger-ui"/);
      assert.match(docsOpenApiResponse.headers.get("content-type") ?? "", /application\/json/);
      const openApi = await docsOpenApiResponse.json() as { openapi: string; servers: Array<{ url: string }> };
      assert.equal(openApi.openapi, "3.1.0");
      assert.equal(openApi.servers[0]?.url, "https://api.withneo.app");
      assert.match(docsSwaggerAssetResponse.headers.get("content-type") ?? "", /text\/css/);
      assert.equal(docsLogoResponse.status, 200);
      assert.match(docsLogoResponse.headers.get("content-type") ?? "", /image\/png/);

      const homesRobots = await fetch(`${baseUrl}/robots.txt`, { headers: { "x-forwarded-host": "homes.withneo.app" } });
      const commerceSitemap = await fetch(`${baseUrl}/sitemap.xml`, { headers: { "x-forwarded-host": "shop.withneo.app" } });
      assert.equal(await homesRobots.text(), "User-agent: *\nAllow: /\nSitemap: https://withneo.app/sitemap.xml\n");
      assert.match(commerceSitemap.headers.get("content-type") ?? "", /application\/xml/);
      const commerceUrls = await commerceSitemap.text();
      assert.match(commerceUrls, /https:\/\/shop\.withneo\.app\/privacy/);
      assert.doesNotMatch(commerceUrls, /<loc>https:\/\/shop\.withneo\.app\/<\/loc>/);
      const homesUrls = await (await fetch(`${baseUrl}/sitemap.xml`, { headers: { "x-forwarded-host": "homes.withneo.app" } })).text();
      assert.doesNotMatch(homesUrls, /homes\.withneo\.app/);
    } finally {
      await close(server);
    }
  });
});

test("the app host serves the homepage when it is also the parent site", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({
      db,
      env: { ...testEnv, APP_ENV: "production", APP_URL: "https://app.withneo.app", NEO_PARENT_SITE_URL: "https://app.withneo.app", PUBLIC_SITE_URL: "https://shop.withneo.app" },
    });
    try {
      const response = await fetch(await listen(server), { headers: { "x-forwarded-host": "app.withneo.app" }, redirect: "manual" });
      assert.equal(response.status, 200);
    } finally {
      await close(server);
    }
  });
});

test("health identifies the exact release and provider environment used by staging evidence", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({
      db,
      env: {
        ...testEnv,
        APPLICATION_RELEASE: "neo-app@staging-candidate",
        APPLICATION_IMAGE_DIGEST: `sha256:${"a".repeat(64)}`,
        PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-lagos-1",
        COMMERCE_OPEN_BETA_ENABLED: true,
        HOMES_OPEN_BETA_ENABLED: true,
      },
    });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/health`);
      const health = await response.json() as Record<string, unknown>;
      assert.equal(response.status, 200);
      assert.equal(health.applicationRelease, "neo-app@staging-candidate");
      assert.equal(health.applicationImageDigest, `sha256:${"a".repeat(64)}`);
      assert.equal(health.providerEnvironment, "staging-lagos-1");
      assert.deepEqual(health.publicTesting, { commerce: true, homes: true, stagingOpenAccess: false });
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
      PUBLIC_SITE_URL: "https://neo.example",
      APP_URL: "https://neo.example",
      API_URL: "https://neo.example",
      DOCS_URL: "https://neo.example",
    };
    const server = createAppServer({ db, env });

    try {
      const baseUrl = await listen(server);
      const appResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "app.neo.example" }, redirect: "manual" });
      const apiResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "api.neo.example" } });
      const docsResponse = await fetch(baseUrl, { headers: { "x-forwarded-host": "docs.neo.example" } });

      assert.equal(appResponse.status, 302);
      assert.equal(appResponse.headers.get("location"), "https://neo.example");
      assert.deepEqual(await apiResponse.json(), {
        name: "Neo API",
        status: "ok",
        health: "https://api.neo.example/health",
        ready: "https://api.neo.example/ready",
        docs: "https://docs.neo.example",
      });
      assert.match(await docsResponse.text(), /Learn how Neo works/);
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
    const logo = await webResponseForRequest(db, testEnv, "GET", "/assets/brand/neo/neo-mark.png");

    assert.equal(privacy?.status, 200);
    assert.match(String(privacy?.body), /Neo Privacy Policy/);
    assert.match(String(privacy?.body), /OpenAI for constrained conversation planning/);
    assert.match(String(privacy?.body), /does not collect or store raw card details/);
    assert.equal(terms?.status, 200);
    assert.match(String(terms?.body), /Neo Terms of Service/);
    assert.equal(deletion?.status, 200);
    assert.match(String(deletion?.body), /Delete my Neo data/);
    assert.match(String(deletion?.body), /within 30 days/);
    assert.match(String(privacy?.body), /href="\/privacy" aria-current="page"/);
    assert.match(String(terms?.body), /href="\/docs">Docs<\/a>/);
    assert.equal(logo?.status, 200);
    assert.equal(logo?.contentType, "image/png");
    assert.ok(Buffer.isBuffer(logo?.body));
    assert.ok((logo?.body.length ?? 0) > 1_000);
  });

  for (const page of [renderPrivacyPolicyPage(), renderTermsPage(), renderDataDeletionPage()]) {
    assert.match(page, /src="\/assets\/brand\/neo\/neo-mark\.png"/);
    assert.match(page, /rel="icon"/);
    assert.match(page, /href="\/privacy"/);
    assert.match(page, /href="\/terms"/);
    assert.match(page, /href="\/data-deletion"/);
    assert.match(page, /Neo Commerce Labs Ltd/);
    assert.match(page, /<h1>[^<]+<\/h1>/);
    assert.match(page, /<html lang="en-NG">/);
    assert.match(page, /href="#main"[\s\S]*id="main"/);
    // One look with the homepage: the shared system type, and none of the retired labels, blue, or panels.
    assert.match(page, /--neo-font-sans: -apple-system, BlinkMacSystemFont,/);
    assert.doesNotMatch(page, /@font-face|\/assets\/fonts\//);
    assert.doesNotMatch(page, /neo-web-system\.css|class="eyebrow"|126b8e|Geist Sans/);
  }

  assert.match(renderDocumentationHomePage({
    ...testEnv,
    APP_ENV: "production",
    PUBLIC_SITE_URL: "https://shop.withneo.app",
    APP_URL: "https://app.withneo.app",
    API_URL: "https://api.withneo.app",
    DOCS_URL: "https://docs.withneo.app",
  }), /https:\/\/api\.withneo\.app\/ready/);

  const localDocs = renderDocumentationHomePage(testEnv);
  assert.match(localDocs, /href="\/"[^>]*>Neo home<\/a>/);
  assert.match(localDocs, /href="\/ready">Service readiness<\/a>/);
  assert.doesNotMatch(localDocs, />Neo (?:Commerce|Homes)<\/a>|href="\/(?:commerce|homes)"/);
});

test("parent page uses one Neo number and never a product number", async () => {
  await withWebDbAsync(async (db) => {
    const homesRouteEnv: RuntimeEnv = {
      ...testEnv,
      WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
        routeId: "homes-primary",
        businessAccountId: "homes-waba",
        phoneNumberId: "homes-phone",
        tenantId: "neo-homes",
        domain: "homes",
        environment: "test",
        eventContractVersion: "neo-homes-provider-events-v1",
        turnContractVersion: "neo-homes-whatsapp-turn-v1",
        displayPhoneNumber: "+2349165853918",
        credentialProfileId: "homes-meta-primary",
        credentialVersion: "homes-meta-test-a",
        featureProfileId: "homes-whatsapp-primary",
        templateProfileId: "homes-templates-primary",
        flowProfileId: "homes-flows-primary",
        evidenceProfileId: "homes-release-primary",
        enabled: true,
      }]),
    };
    const landing = await webResponseForRequest(db, homesRouteEnv, "GET", "/");
    assert.equal(landing?.status, 200);
    const landingHtml = String(landing?.body);
    assert.match(landingHtml, /<title>Neo \| Get things done on WhatsApp<\/title>/);
    assert.match(landingHtml, /<h1 id="hero-title">Get things done <span class="said">on WhatsApp\.<\/span><\/h1>/);
    assert.match(landingHtml, /rel="canonical" href="\/"/);
    assert.match(landingHtml, /href="\/docs"/);
    // The server puts the shared type system into the page, and no font is downloaded.
    assert.match(landingHtml, /--neo-font-sans: -apple-system, BlinkMacSystemFont,/);
    assert.doesNotMatch(landingHtml, /__NEO_TYPOGRAPHY__|@font-face|\/assets\/fonts\//);
    const siteEnv = { ...testEnv, NEO_PARENT_SITE_URL: "https://withneo.app", NEO_COMMERCE_SITE_URL: "https://shop.withneo.app", NEO_HOMES_SITE_URL: "https://homes.withneo.app" };
    const missing = await webResponseForRequest(db, siteEnv, "GET", "/nothing-here", undefined, { hostname: "withneo.app" });
    assert.equal(missing?.status, 404);
    assert.match(String(missing?.body), /href="\/">Go to the homepage<\/a>/);
    for (const [method, hostname] of [["GET", "api.withneo.app"], ["GET", "shop.withneo.app"], ["GET", "homes.withneo.app"], ["HEAD", "withneo.app"], ["POST", "withneo.app"]] as const) {
      assert.equal(await webResponseForRequest(db, siteEnv, method, "/nothing-here", undefined, { hostname }), undefined, `${method} ${hostname}`);
    }
    assert.equal((await webResponseForRequest(db, testEnv, "GET", "/assets/landing/city/og-neo-city.jpg"))?.status, 200);
    // The parent page never links to product subdomains or a product-specific number.
    assert.doesNotMatch(landingHtml, /__[A-Z_]+__|href="\/(?:commerce|homes)"|2349165853918/);
    assert.doesNotMatch(landingHtml, /wa\.me\//);
    // Without a number there is no "Message Neo" button, only a plain sentence.
    assert.match(landingHtml, /<a class="button" hidden /);
    assert.match(landingHtml, /You can’t message Neo from this page yet\./);
    assert.doesNotMatch(landingHtml, /neo-(?:commerce|homes)-logo\.png/);
    assert.match(landingHtml, /Neo Commerce Labs Ltd/);
    assert.doesNotMatch(landingHtml, /not public|invite-only|controlled qualification/i);
    assert.match(landingHtml, /href="\/privacy"/);
    assert.match(landingHtml, /href="\/terms"/);
    assert.match(landingHtml, /href="\/data-deletion"/);

    // The Commerce sender alone never becomes the parent page's number.
    const commerceOnly = await webResponseForRequest(db, { ...homesRouteEnv, PUBLIC_WHATSAPP_PHONE_NUMBER: "+2347041074812" }, "GET", "/");
    assert.doesNotMatch(String(commerceOnly?.body), /wa\.me\/|2347041074812/);

    const oneNumber = await webResponseForRequest(db, {
      ...homesRouteEnv,
      PUBLIC_WHATSAPP_PHONE_NUMBER: "+2347041074812",
      NEO_WHATSAPP_PHONE_NUMBER: "+1 202 555 0174",
    }, "GET", "/");
    const oneNumberHtml = String(oneNumber?.body);
    const links = oneNumberHtml.match(/https:\/\/wa\.me\/\d+/g) ?? [];
    assert.deepEqual(links, ["https://wa.me/12025550174"]);
    assert.match(oneNumberHtml, /<a class="button" href="https:\/\/wa\.me\/12025550174\?text=Hi%20Neo" /);
    assert.doesNotMatch(oneNumberHtml, /You can’t message Neo/);

    const malformed = await webResponseForRequest(db, { ...testEnv, NEO_WHATSAPP_PHONE_NUMBER: "call us" }, "GET", "/");
    assert.doesNotMatch(String(malformed?.body), /wa\.me\//);
    assert.match(String(malformed?.body), /<a class="button" hidden /);

    const runtime = await webResponseForRequest(db, testEnv, "GET", "/assets/landing/city/main.js");
    assert.equal(runtime?.status, 200);
    assert.equal(runtime?.contentType, "text/javascript; charset=utf-8");
    assert.equal(runtime?.headers?.["X-Content-Type-Options"], "nosniff");
    const versionMatch = String(runtime?.body).match(/from "\.\/config\.js\?v=([0-9a-f]{10})"/);
    assert.ok(versionMatch, "module imports must be versioned to prevent cached script skew");
    const versionedRuntime = await webResponseForRequest(db, testEnv, "GET", `/assets/landing/city/main.js?v=${versionMatch[1]}`);
    assert.equal(versionedRuntime?.status, 200);
    assert.equal(versionedRuntime?.headers?.["Cache-Control"], "public, max-age=31536000, immutable");
    const versionedBody = String(versionedRuntime?.body);
    assert.match(versionedBody, new RegExp(`from "\\./config\\.js\\?v=${versionMatch[1]}"`));
    assert.match(versionedBody, new RegExp(`from "\\./chat\\.js\\?v=${versionMatch[1]}"`));
    assert.equal((await webResponseForRequest(db, testEnv, "GET", `/assets/landing/city/config.js?v=${versionMatch[1]}`))?.headers?.["Cache-Control"], "public, max-age=31536000, immutable");
    assert.equal((await webResponseForRequest(db, testEnv, "GET", "/assets/landing/city/rive/src/neo-status.rml"))?.status, 404);
    assert.equal((await webResponseForRequest(db, testEnv, "GET", "/assets/landing/city/rive/README.md"))?.status, 404);
    assert.equal((await webResponseForRequest(db, testEnv, "GET", "/assets/landing/city/../landing-parent.html"))?.status, 404);

    assert.doesNotMatch(landingHtml, /shopwithneo\.com/);

    for (const path of [
      "/assets/web/neo-web-system.css",
      "/assets/web/neo-scroll-motion.js",
      "/assets/brand/neo/neo-logo.png",
      "/assets/brand/neo/neo-mark.png",
      "/assets/brand/commerce/neo-commerce-logo.png",
      "/assets/brand/commerce/neo-commerce-mark.png",
      "/assets/brand/homes/neo-homes-logo.png",
      "/assets/brand/homes/neo-homes-mark.png",
      "/assets/landing/buyer-entry.jpg",
      "/assets/landing/buyer-entry.png",
      "/assets/landing/seller-entry.jpg",
      "/assets/landing/seller-entry.png",
      "/assets/landing/neo-conversation-hero-v3.jpg",
      "/assets/landing/neo-conversation-hero-v3-800.jpg",
      "/assets/landing/neo-main-street.jpg",
      "/assets/landing/neo-main-street.avif",
      "/assets/landing/neo-main-street-768.avif",
      "/assets/landing/neo-commerce-conversation-v2.jpg",
      "/assets/landing/neo-commerce-conversation-v2-800.jpg",
      "/assets/landing/neo-homes-conversation-v2.jpg",
      "/assets/landing/neo-homes-conversation-v2-800.jpg",
    ]) {
      const asset = await webResponseForRequest(db, testEnv, "GET", path);
      assert.equal(asset?.status, 200, path);
      assert.ok(Buffer.isBuffer(asset?.body), path);
      assert.ok((asset?.body.length ?? 0) > 1_000, path);
    }

    for (const stalePath of ["/assets/neo-logo.png", "/assets/neo-logo-mark.png", "/assets/neo-logo.svg"]) {
      const staleAsset = await webResponseForRequest(db, testEnv, "GET", stalePath);
      assert.equal(staleAsset?.status, 404, stalePath);
    }

    assert.doesNotMatch(landingHtml, /buyer-native-group-deal/);
    assert.doesNotMatch(landingHtml, /buyer-native-tracking-review/);
    assert.doesNotMatch(landingHtml, /seller-native-order/);
    assert.doesNotMatch(landingHtml, /action="\/waitlist"/);
    assert.doesNotMatch(landingHtml, /buyer-school-bundle/);
    assert.doesNotMatch(landingHtml, /buyer-group-buy-groceries/);
    assert.doesNotMatch(landingHtml, /buyer-compare-power-banks/);
  });
});

test("Commerce and Homes have no public page and old links open the Neo homepage", async () => {
  await withWebDbAsync(async (db) => {
    const siteEnv = { ...testEnv, NEO_PARENT_SITE_URL: "https://withneo.app", NEO_COMMERCE_SITE_URL: "https://shop.withneo.app", NEO_HOMES_SITE_URL: "https://homes.withneo.app" };
    for (const [hostname, path] of [["shop.withneo.app", "/"], ["homes.withneo.app", "/"], ["withneo.app", "/commerce"], ["withneo.app", "/homes"], ["shop.withneo.app", "/commerce"], ["homes.withneo.app", "/homes"]] as const) {
      const response = await webResponseForRequest(db, siteEnv, "GET", path, undefined, { hostname });
      assert.equal(response?.status, 302, `${hostname}${path}`);
      assert.equal(response?.headers?.Location, "https://withneo.app", `${hostname}${path}`);
      assert.equal(response?.headers?.["X-Robots-Tag"], "noindex");
    }
    for (const path of ["/commerce", "/homes"]) {
      assert.equal((await webResponseForRequest(db, testEnv, "GET", path))?.headers?.Location, "/", path);
    }

    // A product host with no parent site configured must not redirect to itself.
    const noParent = await webResponseForRequest(db, { ...testEnv, NEO_HOMES_SITE_URL: "https://homes.withneo.app" }, "GET", "/", undefined, { hostname: "homes.withneo.app" });
    assert.equal(noParent?.headers?.Location, testEnv.APP_URL);

    // Nor may the homepage when it is on the legacy Commerce host.
    const legacyParent = { ...siteEnv, NEO_PARENT_SITE_URL: undefined, PUBLIC_SITE_URL: "https://shopwithneo.com", NEO_LEGACY_COMMERCE_SITE_URL: "https://shopwithneo.com" };
    assert.equal((await webResponseForRequest(db, legacyParent, "GET", "/", undefined, { hostname: "shop.withneo.app" }))?.headers?.Location, "https://shopwithneo.com");
    assert.equal((await webResponseForRequest(db, legacyParent, "GET", "/", undefined, { hostname: "shopwithneo.com" }))?.status, 200);

    const legacyShop = { ...siteEnv, NEO_COMMERCE_SITE_URL: undefined, PUBLIC_SITE_URL: "https://shopwithneo.com", NEO_LEGACY_COMMERCE_SITE_URL: "https://shopwithneo.com" };
    assert.equal((await webResponseForRequest(db, legacyShop, "GET", "/privacy", undefined, { hostname: "shopwithneo.com" }))?.status, 200);

    // The rest of both hosts still works.
    assert.equal((await webResponseForRequest(db, siteEnv, "GET", "/privacy", undefined, { hostname: "shop.withneo.app" }))?.status, 200);
    assert.equal((await webResponseForRequest(db, siteEnv, "GET", "/homes/photos/missing", undefined, { hostname: "homes.withneo.app" }))?.status, 404);

    for (const path of ["/docs", "/docs/overview", "/docs/runtime-topology"]) {
      assert.doesNotMatch(String((await webResponseForRequest(db, testEnv, "GET", path))?.body), /href="[^"]*(?:\/commerce|\/homes|shop\.withneo\.app|homes\.withneo\.app)"/, path);
      assert.doesNotMatch(String((await webResponseForRequest(db, siteEnv, "GET", path))?.body), /href="[^"]*(?:\/commerce|\/homes|shop\.withneo\.app|homes\.withneo\.app)"/, path);
    }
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
    assert.equal(unsupported?.status, 404);
    assert.equal(unsupported?.contentType, "text/plain; charset=utf-8");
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
      assert.match(homeBody, /Neo \| Get things done on WhatsApp/);
      assert.doesNotMatch(homeBody, /invite-only, controlled experience/i);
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

test("external checkout route records a click and only redirects to the approved provider destination", async () => {
  await withWebDbAsync(async (db) => {
    const buyer = await createUser(db, { phoneNumber: "+2348091010112", roles: ["buyer"] });
    const sessionId = "external-checkout-web-session";
    const now = "2026-08-12T10:00:00.000Z";
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, state, metadata_json, started_at, last_message_at,
        conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_external_supply_results', '{}', $4, $4, $5, 1, 1, 'active')`,
      [sessionId, buyer.id, buyer.phoneNumber, now, `whatsapp:${buyer.phoneNumber}`],
    );
    const externalOffer: CommerceSupplyOffer = {
      providerId: "external-fixture", providerKind: "external_fixture", providerLabel: "External supplier (fixture)", externalProductId: "airpods-pro-2-usbc",
      canonicalKey: "apple-airpods-pro-2-usbc", title: "Apple AirPods Pro 2 USB-C", attributes: { connector: "USB-C" },
      price: 335_000_00, currency: "NGN", availability: "listed", availabilityConfidence: 0.74, matchConfidence: 0.96,
      checkoutRoute: { type: "external_deep_link", url: "https://external-supply.fixture.test/airpods-pro-2-usbc" },
      fetchedAt: now, expiresAt: "2030-01-01T00:00:00.000Z",
    };
    const recorded = await recordCommerceSupplySearch(db, {
      buyerId: buyer.id, chatSessionId: sessionId, rawRequest: "AirPods Pro 2 USB-C", normalizedQuery: "AirPods Pro 2 USB-C",
      search: {
        query: "AirPods Pro 2 USB-C", offers: [externalOffer],
        searches: [{ providerId: "external-fixture", providerMode: "fixture", status: "completed", resultCount: 1, latencyMs: 3, attemptCount: 1, cacheHit: false }],
      },
      now,
    });
    const route = await createExternalCheckoutRoute(db, {
      buyerId: buyer.id, chatSessionId: sessionId, offer: recorded.offers[0]!, appUrl: testEnv.APP_URL, now,
    });

    const response = await webResponseForRequest(db, testEnv, "GET", new URL(route.trackedUrl).pathname);
    const missing = await webResponseForRequest(db, testEnv, "GET", "/r/external/not-a-current-route");

    assert.ok(response);
    assert.ok(missing);
    assert.equal(response.status, 303);
    assert.equal(response.headers?.Location, externalOffer.checkoutRoute.type === "external_deep_link" ? externalOffer.checkoutRoute.url : undefined);
    assert.equal(response.headers?.["X-Robots-Tag"], "noindex, nofollow");
    assert.equal(response.headers?.["Cache-Control"], "no-store");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM commerce_external_checkout_events WHERE id = $1", [route.eventId]))?.status, "clicked");
    assert.equal(missing.status, 404);
  });
});

test("local Homes sandbox callbacks require explicit mock payment opt-in", async () => {
  await withWebDbAsync(async (db) => {
    for (const [flag, status] of [[undefined, 503], ["true", 400]] as const) {
      const env = readEnv({ APP_ENV: "local", DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL,
        HOMES_ACCESS_SANDBOX_SECRET: "synthetic-homes-sandbox-test", MOCK_PAYMENT_PROVIDER: flag, PROCESS_ROLE: "web" });
      const server = createAppServer({ db, env });
      try {
        const baseUrl = await listen(server);
        const response = await fetch(`${baseUrl}/api/homes/access-passes/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        assert.equal(response.status, status, await response.text());
      } finally {
        await close(server);
      }
    }
  });
});

test("staging web checkout requires both write flags and tester admission, then queues payment", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const tester = "+2348090001111";
    const env: RuntimeEnv = {
      ...testEnv, APP_ENV: "staging", APP_URL: "https://staging.example.test",
      DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL,
      AUTH_SESSION_SECRET: "synthetic-web-checkout-session-fixture", MOCK_NIN_PROVIDER: true,
      PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-web-checkout",
      PRODUCTION_FORBIDDEN_HOSTS: ["production.example.test"],
      PRODUCTION_FORBIDDEN_DB_HOSTS: ["db.production.example.test"],
      STAGING_ALLOWED_RECIPIENT_PHONES: [tester, "+2348090001112"],
      CLOSED_BETA_PHONE_NUMBERS: [tester], MOCK_PAYMENT_PROVIDER: false,
      PAYSTACK_SECRET_KEY: "sk_test_staging_web_fixture",
      PAYMENT_DELIVERY_MODE: undefined,
      PROCESS_ROLE: "web",
    };
    let paymentCalls = 0;
    const paymentProvider: PaymentProvider = {
      ...mockPaymentProvider,
      name: "paystack",
      async initiatePayment() { paymentCalls += 1; throw new Error("Unexpected direct payment"); },
    };
    const counts = async () => await db.queryOne(
      `SELECT (SELECT COUNT(*)::int FROM orders) orders,
              (SELECT COUNT(*)::int FROM inventory_ledger WHERE type = 'order_reserved') reservations,
              (SELECT COUNT(*)::int FROM outbox_commands WHERE command_type = 'payment_initialize') queued`,
    );
    const page = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
    assert.ok(page);
    const deal = await createGroupDeal(db, {
      actor: { actorType: "user", actorId: fixture.ownerId }, merchantId: fixture.merchantId,
      productVariantId: page.selected.variant.id, threshold: 2,
      discountedPrice: 16_000_00, deadlineAt: new Date(Date.now() + 60_000),
    });
    const checkoutPath = `/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`;
    async function checkout(writeFlags: boolean, phoneNumber: string, path = checkoutPath) {
      const server = createAppServer({ db, paymentProvider, env: {
        ...env, AUTOMATED_COMMERCE_WRITES_ENABLED: writeFlags, CLOSED_BETA_PROVIDER_WRITES_ENABLED: writeFlags,
      } });
      try {
        const baseUrl = await listen(server);
        const response = await fetch(`${baseUrl}${path}`, {
          method: "POST",
          body: new URLSearchParams({ buyerName: "Staging Buyer", phoneNumber, line1: "4 Buyer Street",
            city: "Yaba", state: "Lagos", paymentMethod: "bank_transfer" }),
        });
        return { status: response.status, body: await response.text() };
      } finally {
        await close(server);
      }
    }
    const empty = { orders: 0, reservations: 0, queued: 0 };
    const disabled = await checkout(false, tester);
    assert.equal(disabled.status, 400);
    assert.match(disabled.body, /Staging checkout writes are disabled/);
    assert.deepEqual(await counts(), empty);
    assert.equal(paymentCalls, 0);
    assert.equal((await checkout(true, "+2348090001112")).status, 400);
    assert.equal((await checkout(false, tester, `/deals/${deal.code}`)).status, 400);
    assert.equal((await checkout(true, "+2348090001112", `/deals/${deal.code}`)).status, 400);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM group_deal_participants"))?.count, 0);
    assert.deepEqual(await counts(), empty);
    const approved = await checkout(true, tester);
    assert.equal(approved.status, 201, approved.body.match(/role="alert"[^>]*>([^<]+)/)?.[1] ?? "Approved checkout failed");
    assert.deepEqual(await counts(), { orders: 1, reservations: 1, queued: 1 });
    assert.equal(paymentCalls, 0);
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
          const body = JSON.parse(await new Response(init?.body).text()) as { reference: string; amount: number; callback_url?: string };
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

test("the checkout form sent twice makes one order with one payment, and a new page makes another order", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const path = `/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`;
    const originalFetch = globalThis.fetch;
    const count = async () => (await db.queryOne<{ orders: number; payments: number; reserved: number; addresses: number }>(
      `SELECT (SELECT COUNT(*)::int FROM orders) orders, (SELECT COUNT(*)::int FROM payments) payments,
              (SELECT COALESCE(SUM(reserved_quantity), 0)::int FROM product_variants) reserved, (SELECT COUNT(*)::int FROM addresses) addresses`))!;
    for (const mock of [true, false]) {
      const before = await count();
      const server = createAppServer({ db, env: { ...testEnv, MOCK_PAYMENT_PROVIDER: mock, PAYSTACK_SECRET_KEY: "sk_test_paystack" } });
      try {
        globalThis.fetch = (async (url, init) => {
          if (String(url) !== "https://api.paystack.co/transaction/initialize") return originalFetch(url, init);
          await new Promise((resolve) => setTimeout(resolve, 100));
          const { reference } = JSON.parse(await new Response(init?.body).text()) as { reference: string };
          return Response.json({ status: true, data: { authorization_url: `https://checkout.paystack.test/pay/${reference}`, reference } });
        }) as typeof fetch;
        const baseUrl = await listen(server);
        const openPage = async () => (await (await fetch(baseUrl + path)).text()).match(/name="checkoutKey" value="([^"]+)"/)![1]!;
        const send = async (checkoutKey: string | undefined, changed: Record<string, string> = {}) => {
          const response = await fetch(baseUrl + path, { method: "POST", body: new URLSearchParams({ buyerName: "Ada Buyer", phoneNumber: mock ? "08090001111" : "08090002222", line1: "4 Buyer Street",
            city: "Yaba", state: "Lagos", paymentMethod: "bank_transfer", ...(checkoutKey && { checkoutKey }), ...changed }) });
          const body = await response.text();
          return { status: response.status, order: body.match(/NEO-[A-Z0-9-]+/)?.[0], body };
        };
        const key = await openPage();
        const taps = [...await Promise.all([send(key), send(key), send(key)]), await send(key)];
        assert.deepEqual(taps.map((tap) => tap.status), [201, 201, 201, 201], taps.find((tap) => tap.status !== 201)?.body.match(/role="alert"[^>]*>([^<]+)/)?.[1] ?? "a tap was refused");
        assert.equal(new Set(taps.map((tap) => tap.order)).size, 1, "every tap shows the same order");
        assert.deepEqual(await count(), { orders: before.orders + 1, payments: before.payments + 1, reserved: before.reserved + 1, addresses: before.addresses + 1 });
        const order = await latestOrder(db);

        const changed = await send(key, { line1: "9 Other Street" });
        assert.equal(changed.status, 201);
        assert.notEqual(changed.order, order.orderNumber, "a changed form is another order");
        const again = await send(await openPage());
        assert.ok(again.status === 201 && ![order.orderNumber, changed.order].includes(again.order), "so is a new page");

        await db.execute("UPDATE orders SET status = 'paid' WHERE id = $1", [order.id]);
        const paid = await send(key);
        assert.equal(paid.status, 400);
        assert.match(paid.body, new RegExp(`You already sent this form, and it made order ${order.orderNumber}, which is now paid\\. No new order was made\\.`));
        assert.doesNotMatch(paid.body, /checkout\.paystack\.test/, "no link to pay for it a second time");
        assert.equal((await count()).orders, before.orders + 3);
        if (mock) await db.execute("UPDATE product_variants SET quantity_available = quantity_available + 5");
      } finally {
        globalThis.fetch = originalFetch;
        await close(server);
      }
    }
  });
});

/** Two taps of one form, each held at the provider until the test answers it. With `earlier`, the order already had a payment that ended that way. */
async function twoTapsAtProvider(db: AppDatabase, earlier?: "failed" | "expired") {
  const fixture = await createStoreFixture(db);
  await db.execute("UPDATE product_variants SET quantity_available = 1");
  const page = await getPublicProductPage(db, fixture.storeSlug, fixture.productId);
  assert.ok(page);
  const input = { buyerName: "Ada Buyer", phoneNumber: "+2348090001111", line1: "4 Buyer Street", city: "Yaba", state: "Lagos", paymentMethod: "bank_transfer" as const, checkoutKey: "one-page" };
  const env: RuntimeEnv = { ...testEnv, MOCK_PAYMENT_PROVIDER: false, PAYSTACK_SECRET_KEY: "sk_test_paystack" };
  if (earlier) {
    const first = await submitCheckoutForEnv(db, env, page, input, { ...mockPaymentProvider, name: "paystack", initiatePayment: async () => ({ providerReference: "old", method: "payment_link", status: "pending", checkoutUrl: "https://checkout.paystack.test/pay/old" }) });
    await db.execute("UPDATE payments SET status = $1 WHERE id = $2", [earlier, first.payment.id]);
  }
  const tap = async () => {
    let asked!: () => void, answer!: (link?: string) => void;
    const atProvider = new Promise<void>((resolve) => { asked = resolve; });
    const answered = new Promise<string | undefined>((resolve) => { answer = resolve; });
    const provider: PaymentProvider = { ...mockPaymentProvider, name: "paystack", initiatePayment: async () => {
      asked();
      const link = await answered;
      if (!link) throw new Error("Duplicate Transaction Reference");
      return { providerReference: link, method: "payment_link", status: "pending", checkoutUrl: `https://checkout.paystack.test/pay/${link}` };
    } };
    const state = { ended: false, answer, page: submitCheckoutForEnv(db, env, page, input, provider).then((shown) => shown.payment.checkoutUrl, (error: Error) => error.message).finally(() => { state.ended = true; }) };
    await atProvider;
    return state;
  };
  const state = async () => await db.queryOne(`SELECT (SELECT string_agg(status, ',') FROM orders) orders, (SELECT COUNT(*)::int FROM payments) payments, (SELECT SUM(reserved_quantity)::int FROM product_variants WHERE product_id = $1) reserved`, [fixture.productId]);
  return { taps: [await tap(), await tap()] as const, tap, state };
}

for (const failing of [0, 1] as const) {
  test(`when tap ${failing + 1} of 2 fails while the other is still at the provider, both show the other one's link`, async () => {
    await withWebDbAsync(async (db) => {
      const { taps, state } = await twoTapsAtProvider(db);
      taps[failing].answer();
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.deepEqual(await state(), { orders: "awaiting_payment", payments: 0, reserved: 1 }, "the order is kept for the other tap");
      taps[1 - failing]!.answer("open");
      const link = "https://checkout.paystack.test/pay/open";
      assert.deepEqual(await Promise.all(taps.map((tap) => tap.page)), [link, link]);
      assert.deepEqual(await state(), { orders: "payment_pending", payments: 1, reserved: 1 });
    });
  });
}

test("when one tap has its link before the other fails, both show it", async () => {
  await withWebDbAsync(async (db) => {
    const { taps, state } = await twoTapsAtProvider(db);
    taps[1].answer("open");
    await taps[1].page;
    taps[0].answer();
    const link = "https://checkout.paystack.test/pay/open";
    assert.deepEqual(await Promise.all(taps.map((tap) => tap.page)), [link, link]);
    assert.deepEqual(await state(), { orders: "payment_pending", payments: 1, reserved: 1 });
  });
});

test("when both taps fail the order is cancelled once and its stock is free, and a tap that ended in a restart does not hold it", async () => {
  await withWebDbAsync(async (db) => {
    const { taps, state } = await twoTapsAtProvider(db);
    taps[0].answer();
    await new Promise((resolve) => setTimeout(resolve, 300));
    taps[1].answer();
    assert.deepEqual(await Promise.all(taps.map((tap) => tap.page)), ["Duplicate Transaction Reference", "Duplicate Transaction Reference"]);
    assert.deepEqual(await state(), { orders: "cancelled", payments: 0, reserved: 0 });
  });
  await withWebDbAsync(async (db) => {
    const { taps, state } = await twoTapsAtProvider(db);
    // The first tap's server stopped a minute ago, so it never answers.
    await db.execute("UPDATE audit_logs SET created_at = $1 WHERE id = (SELECT id FROM audit_logs WHERE action = 'checkout.payment_asked' ORDER BY created_at, id LIMIT 1)", [new Date(Date.now() - 60_000).toISOString()]);
    taps[1].answer();
    assert.equal(await taps[1].page, "Duplicate Transaction Reference");
    assert.deepEqual(await state(), { orders: "cancelled", payments: 0, reserved: 0 });
    taps[0].answer();
    await taps[0].page;
  });
});

for (const earlier of ["failed", "expired"] as const) {
  for (const failing of [0, 1] as const) {
    test(`after a payment ${earlier}, when retry ${failing + 1} of 2 is refused while the other is at the provider, both show the new link`, async () => {
      await withWebDbAsync(async (db) => {
        const { taps, state } = await twoTapsAtProvider(db, earlier);
        taps[failing].answer();
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.deepEqual(await state(), { orders: "payment_pending", payments: 1, reserved: 1 });
        taps[1 - failing]!.answer("new");
        const link = "https://checkout.paystack.test/pay/new";
        assert.deepEqual(await Promise.all(taps.map((tap) => tap.page)), [link, link]);
        assert.deepEqual(await state(), { orders: "payment_pending", payments: 2, reserved: 1 });
      });
    });
  }

  test(`after a payment ${earlier}, a refused retry shows the link that the other one already has, and when both fail the order and its stock are kept for another try`, async () => {
    await withWebDbAsync(async (db) => {
      const { taps, state } = await twoTapsAtProvider(db, earlier);
      taps[1].answer("new");
      await taps[1].page;
      taps[0].answer();
      const link = "https://checkout.paystack.test/pay/new";
      assert.deepEqual(await Promise.all(taps.map((tap) => tap.page)), [link, link]);
      assert.deepEqual(await state(), { orders: "payment_pending", payments: 2, reserved: 1 });
    });
    await withWebDbAsync(async (db) => {
      const { taps, tap, state } = await twoTapsAtProvider(db, earlier);
      const started = Date.now();
      taps[0].answer();
      await new Promise((resolve) => setTimeout(resolve, 300));
      taps[1].answer();
      for (const shown of await Promise.all(taps.map((each) => each.page))) assert.match(shown ?? "", /^We could not get a payment link for order NEO-[A-Z0-9-]+\. Your order is kept\./);
      assert.ok(Date.now() - started < 5_000, "no wait for a tap that has already ended");
      assert.deepEqual(await state(), { orders: "payment_pending", payments: 1, reserved: 1 });
      const again = await tap();
      again.answer("third");
      assert.equal(await again.page, "https://checkout.paystack.test/pay/third");
      assert.deepEqual(await state(), { orders: "payment_pending", payments: 2, reserved: 1 }, "still the one order");
    });
  });
}

test("a tap that waits is told when the old link was paid meanwhile, and gets no other link", async () => {
  await withWebDbAsync(async (db) => {
    const { taps } = await twoTapsAtProvider(db, "expired");
    taps[0].answer();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await db.execute("UPDATE orders SET status = 'paid'");
    assert.match(await taps[0].page ?? "", /You already sent this form, and it made order NEO-[A-Z0-9-]+, which is now paid\./);
    taps[1].answer();
    await taps[1].page;
  });
});

test("the page after a refused retry sends the same form again and gets a link for the same order, also for the last item", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    await db.execute("UPDATE product_variants SET quantity_available = 1");
    let works = true, asked = 0;
    const provider: PaymentProvider = { ...mockPaymentProvider, name: "paystack", initiatePayment: async () => {
      if (!works) throw new Error("Duplicate Transaction Reference");
      return { providerReference: `link-${++asked}`, method: "payment_link", status: "pending", checkoutUrl: `https://checkout.paystack.test/pay/link-${asked}` };
    } };
    const server = createAppServer({ db, env: { ...testEnv, MOCK_PAYMENT_PROVIDER: false, PAYSTACK_SECRET_KEY: "sk_test_paystack" }, paymentProvider: provider });
    try {
      const url = `${await listen(server)}/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`;
      const hidden = (html: string) => Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [match[1]!, match[2]!]));
      const send = async (fields: Record<string, string>) => {
        const response = await fetch(url, { method: "POST", body: new URLSearchParams(fields) });
        const html = await response.text();
        return { status: response.status, cache: response.headers.get("cache-control"), html, order: html.match(/NEO-[A-Z0-9-]+/)?.[0], link: html.match(/https:\/\/checkout\.paystack\.test\/pay\/[^"]+/)?.[0] };
      };
      const sent = { ...hidden(await (await fetch(url)).text()), buyerName: "Ada Buyer", phoneNumber: "08090001111", line1: "4 Buyer Street", city: "Yaba", state: "Lagos", quantity: "1", paymentMethod: "bank_transfer" };
      const first = await send(sent);
      await db.execute("UPDATE payments SET status = 'failed'");
      works = false;
      const refused = await send(sent);
      assert.deepEqual([refused.status, refused.order, refused.link, refused.cache], [400, first.order, undefined, "private, no-store"]);
      assert.match(refused.html, /Your order is kept\./);
      assert.deepEqual(hidden(refused.html), sent, "nothing to type again, and no new key");
      assert.doesNotMatch(refused.html, /Create order/);
      works = true;
      const again = await send(hidden(refused.html));
      assert.deepEqual([again.status, again.order, again.link], [201, first.order, "https://checkout.paystack.test/pay/link-2"]);
      assert.deepEqual(await db.queryOne("SELECT (SELECT COUNT(*)::int FROM orders) orders, (SELECT SUM(reserved_quantity)::int FROM product_variants) reserved"), { orders: 1, reserved: 1 });
    } finally {
      await close(server);
    }
  });
});

test("a form sent to another store's address shows nothing of its order, also when the product or the store changed hands", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const seller = await createUser(db, { phoneNumber: "+2348077777777", roles: ["merchant_owner"], name: "Other Seller" });
    const merchant = await createMerchant(db, { ownerUserId: seller.id, businessName: "Trusted Shop", category: "beauty", whatsappNumber: seller.phoneNumber, verificationStatus: "verified", kycLevel: "basic", status: "active" });
    const own = (await db.queryOne<{ id: string; merchant_id: string }>("SELECT id, merchant_id FROM stores WHERE slug = $1", [fixture.storeSlug]))!;
    const other = await createStore(db, { merchantId: merchant.id, name: "Trusted Shop", slug: "trusted-shop", status: "active" });
    // A seller can have only one store, so the store's next owner is somebody without one.
    const buyer = await createUser(db, { phoneNumber: "+2348066666666", roles: ["merchant_owner"], name: "Next Owner" });
    const nextOwner = await createMerchant(db, { ownerUserId: buyer.id, businessName: "Next Owner", category: "beauty", whatsappNumber: buyer.phoneNumber, verificationStatus: "verified", kycLevel: "basic", status: "active" });
    for (const mock of [true, false]) {
      const provider: PaymentProvider = { ...mockPaymentProvider, name: "paystack", initiatePayment: async (request) => ({ providerReference: request.orderNumber, method: "payment_link", status: "pending", checkoutUrl: `https://checkout.paystack.test/pay/${request.orderNumber}` }) };
      const server = createAppServer({ db, env: { ...testEnv, MOCK_PAYMENT_PROVIDER: mock, PAYSTACK_SECRET_KEY: "sk_test_paystack" }, ...(!mock && { paymentProvider: provider }) });
      try {
        const base = await listen(server);
        const url = (slug: string) => `${base}/stores/${slug}/products/${fixture.productId}/checkout`;
        const counts = async () => await db.queryOne("SELECT (SELECT COUNT(*)::int FROM orders) orders, (SELECT COUNT(*)::int FROM payments) payments, (SELECT SUM(reserved_quantity)::int FROM product_variants) reserved");
        const send = async (slug: string, fields: Record<string, string>) => {
          const response = await fetch(url(slug), { method: "POST", body: new URLSearchParams(fields) });
          const html = await response.text();
          return { status: response.status, order: html.match(/NEO-[A-Z0-9-]+/)?.[0], link: html.match(/https:\/\/checkout\.paystack\.test\/pay\/[^"]+/)?.[0] };
        };
        const sent = { ...Object.fromEntries([...(await (await fetch(url(fixture.storeSlug))).text()).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [match[1]!, match[2]!])),
          buyerName: "Ada Buyer", phoneNumber: mock ? "08090001111" : "08090002222", line1: "4 Buyer Street", city: "Yaba", state: "Lagos", quantity: "1", paymentMethod: "bank_transfer" };
        const first = await send(fixture.storeSlug, sent);
        assert.equal(first.status, 201);
        const after = await counts();
        const hides = async (slug: string, status: number, why: string) => {
          assert.deepEqual(await send(slug, sent), { status, order: undefined, link: undefined }, why);
          assert.deepEqual(await counts(), after, why);
        };
        const repeats = async (why: string) => assert.deepEqual(await send(fixture.storeSlug, sent), first, why);
        for (const free of [1, 0]) {
          await db.execute("UPDATE product_variants SET quantity_available = reserved_quantity + $1", [free]);
          await hides(other.slug, 404, "another seller");
          await repeats("its own store");
        }
        await db.execute("UPDATE product_variants SET quantity_available = reserved_quantity + 1");
        await db.execute("UPDATE products SET store_id = $1 WHERE id = $2", [other.id, fixture.productId]);
        await hides(other.slug, 400, "the product is for sale in another store now");
        await hides(fixture.storeSlug, 404, "the product left the store");
        await db.execute("UPDATE products SET store_id = $1 WHERE id = $2", [own.id, fixture.productId]);
        await db.execute("UPDATE stores SET merchant_id = $1 WHERE id = $2", [nextOwner.id, own.id]);
        await hides(fixture.storeSlug, 400, "the store has another seller now");
        await db.execute("UPDATE product_variants SET quantity_available = reserved_quantity");
        await hides(fixture.storeSlug, 404, "and nothing left");
        await db.execute("UPDATE stores SET merchant_id = $1 WHERE id = $2", [own.merchant_id, own.id]);
        await repeats("back in its own store");
        await db.execute("UPDATE product_variants SET quantity_available = reserved_quantity + 1");
      } finally {
        await close(server);
      }
    }
  });
});

test("the form that took the last item shows its order again, and nobody else's form does", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const path = `/stores/${fixture.storeSlug}/products/${fixture.productId}/checkout`;
    const counts = async () => await db.queryOne("SELECT (SELECT COUNT(*)::int FROM orders) orders, (SELECT COUNT(*)::int FROM payments) payments, (SELECT COUNT(*)::int FROM users) users, (SELECT SUM(reserved_quantity)::int FROM product_variants) reserved");
    const links = new Map<string, string>();
    const provider: PaymentProvider = { ...mockPaymentProvider, name: "paystack", initiatePayment: async (request) => {
      const reference = request.idempotencyKey ?? request.orderNumber;
      assert.ok(!links.has(reference), "one request for each payment");
      links.set(reference, `https://checkout.paystack.test/pay/${reference}`);
      return { providerReference: reference, method: "payment_link", status: "pending", checkoutUrl: links.get(reference) };
    } };
    for (const mock of [true, false]) {
      const server = createAppServer({ db, env: { ...testEnv, MOCK_PAYMENT_PROVIDER: mock, PAYSTACK_SECRET_KEY: "sk_test_paystack" }, ...(!mock && { paymentProvider: provider }) });
      try {
        const url = await listen(server) + path;
        await db.execute("UPDATE product_variants SET quantity_available = reserved_quantity + 1");
        const open = async () => Object.fromEntries([...(await (await fetch(url)).text()).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((match) => [match[1]!, match[2]!]));
        const send = async (fields: Record<string, string>) => {
          const response = await fetch(url, { method: "POST", body: new URLSearchParams({ buyerName: "Ada Buyer", phoneNumber: mock ? "08090001111" : "08090002222", line1: "4 Buyer Street", city: "Yaba", state: "Lagos", paymentMethod: "bank_transfer", ...fields }) });
          const html = await response.text();
          return { status: response.status, html, order: html.match(/NEO-[A-Z0-9-]+/)?.[0], link: html.match(/https:\/\/checkout\.paystack\.test\/pay\/[^"]+/)?.[0] };
        };
        const shown = await open();
        const first = await send(shown);
        assert.equal(first.status, 201);
        assert.equal(first.link === undefined, mock);
        const after = await counts();
        const again = await send(shown);
        assert.deepEqual([again.status, again.order, again.link], [201, first.order, first.link]);

        // Another phone, address or page is another form. It learns nothing about this order.
        for (const other of [{ ...shown, phoneNumber: "08090003333" }, { ...shown, line1: "9 Other Street" }, { ...shown, checkoutKey: randomUUID() }, { ...shown, checkoutKey: "" }]) {
          const refused = await send(other);
          assert.equal(refused.status, 404);
          assert.match(refused.html, /We could not find that product for checkout\./);
          assert.deepEqual([refused.order, refused.link], [undefined, undefined]);
        }
        assert.deepEqual(await counts(), after);

        await db.execute("UPDATE orders SET status = 'paid' WHERE order_number = $1", [first.order]);
        const paid = await send(shown);
        assert.equal(paid.status, 404);
        assert.match(paid.html, new RegExp(`You already sent this form, and it made order ${first.order}, which is now paid\\. No new order was made\\.`));
        assert.doesNotMatch(paid.html, /Create order|checkout\.paystack\.test/, "nothing to order and nothing to pay twice");
        assert.deepEqual(await counts(), after);

        await db.execute("UPDATE product_variants SET quantity_available = quantity_available + 1");
        const fresh = await send(await open());
        assert.equal(fresh.status, 201);
        assert.notEqual(fresh.order, first.order, "a new page is a new order once there is stock");
      } finally {
        await close(server);
      }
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
          const body = JSON.parse(await new Response(init?.body).text()) as { reference: string };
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
          metaMessages.push(JSON.parse(await new Response(init?.body).text()));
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
        return (await paymentForOrder(db, order.id))?.status === "confirmed" && metaMessages.length === 4 && Number(outboundCount?.count ?? 0) === 4;
      });
      const confirmedOrder = await getOrder(db, order.id);
      const confirmedPayment = await paymentForOrder(db, order.id);
      const outbound = await db.query<{ provider: string; body: string }>("SELECT provider, body FROM message_events WHERE direction = 'outbound' ORDER BY created_at ASC, id ASC");

      assert.equal(webhookResponse.status, 200);
      assert.equal(confirmedPayment?.status, "confirmed");
      assert.equal(confirmedOrder.status, "paid");
      assert.equal(metaMessages.length, 4);
      assert.deepEqual(
        outbound.map((message) => message.provider),
        ["meta", "meta", "meta", "meta"],
      );
      assert.match(outbound[1]?.body ?? "", /Payment confirmed/);
      assert.match(outbound[3]?.body ?? "", /Prepare it for dispatch/);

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
          metaMessages.push(JSON.parse(await new Response(init?.body).text()));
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
      await waitUntil(async () => (await paymentForOrder(db, order.id))?.status === "confirmed" && metaMessages.length === 4);
      assert.equal((await paymentForOrder(db, order.id))?.status, "confirmed");
      assert.equal((await getOrder(db, order.id)).status, "paid");
      assert.equal(metaMessages.length, 4);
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

    assert.match(html, new RegExp(checkout.order.items[0]!.titleSnapshot));
    assert.match(html, /<img class="hero-image" src="https:\/\/cdn\.example\/wig\.jpg" alt="Lagos Glow Wig">/);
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
    assert.match(html, /will not be posted publicly/i);
    assert.match(html, /data-upload-preview/);
    assert.match(html, /Uploading securely/);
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
    assert.match(html, /5 of 6 complete/);
    assert.match(html, /Courier handoff/);
    assert.match(html, /Payout setup/);
    assert.equal(html.match(/class="current"/g)?.length, 1);
    assert.match(html, /href="\/seller\/payout-account"/);
  });
});

test("seller saves a private courier handoff point without changing buyer delivery addresses", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);
    await db.execute("UPDATE merchants SET pickup_address_id = NULL WHERE id = $1", [merchant.id]);
    const buyerAddress = await createAddress(db, { userId: owner.id, label: "My delivery address", recipientName: "Seller Buying", phoneNumber: owner.phoneNumber, line1: "9 Buyer Close", city: "Abuja", state: "FCT" });
    const server = createAppServer({ db, env: testEnv });
    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const initial = await fetch(`${baseUrl}/seller/handoff`, { headers: { cookie } });
      const initialBody = await initial.text();
      const csrfToken = extractCsrfToken(initialBody);
      assert.match(initialBody, /No handoff point yet/);
      assert.match(initialBody, /never shown as a public shop location/i);

      const saved = await fetch(`${baseUrl}/seller/handoff`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, recipientName: "Warehouse Lead", phoneNumber: fixture.sellerPhone, line1: "22 Rider Collection Road", city: "Ikeja", state: "Lagos", landmark: "Blue gate" }),
        redirect: "manual",
      });
      assert.equal(saved.status, 303);
      const updated = await getMerchant(db, merchant.id);
      assert.ok(updated.pickupAddressId);
      assert.notEqual(updated.pickupAddressId, buyerAddress.id);
      assert.equal((await addressForUser(db, buyerAddress.id, owner.id))?.line1, "9 Buyer Close");
      assert.equal((await addressForUser(db, updated.pickupAddressId, owner.id))?.line1, "22 Rider Collection Road");
    } finally {
      await close(server);
    }
  });
});

test("seller catalogue page renders products, draft form, and listing helper panel", async () => {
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
    assert.match(html, /Save and exit/);
    assert.match(html, /Add photo/);
    assert.match(html, /Use this photo/);
    assert.doesNotMatch(html, /Create and publish/);
  });
});

test("seller catalogue action saves a draft and requires exact publication confirmation", async () => {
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
        intent: "create_draft",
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
    assert.equal(created.product.status, "draft");
    assert.deepEqual(created.product.aiGeneratedFields?.source, "seller_dashboard");

    await assert.rejects(
      submitSellerCatalogueAction(db, page, new URLSearchParams({ intent: "publish", productId: created.product.id }).toString()),
      /Confirm publish/i,
    );
    assert.equal((await getProduct(db, created.product.id)).status, "draft");
    const publicationSessionId = "seller-catalogue-session";
    const publicationSecret = "seller-catalogue-secret";
    const publicationToken = sellerProductPublicationToken(page, created.product.id, publicationSessionId, publicationSecret);
    const publicationHtml = renderSellerCataloguePage(page, undefined, "csrf", { productId: created.product.id, token: publicationToken });
    assert.match(publicationHtml, /Publish Ankara Maxi Dress at ₦25,000 with 3 available\?/);
    assert.match(publicationHtml, /Confirm publish/);
    assert.match(publicationHtml, /Cancel/);
    await submitSellerCatalogueAction(
      db,
      page,
      new URLSearchParams({ intent: "publish", productId: created.product.id, publicationToken }).toString(),
      { sessionId: publicationSessionId, secret: publicationSecret },
    );
    assert.equal((await getProduct(db, created.product.id)).status, "published");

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

    let updatedPage = await getSellerCataloguePage(db, { merchant, user: owner });
    let updated = updatedPage.items.find((item) => item.product.id === created.product.id);
    assert.ok(updated);
    assert.equal(updated.availableForSale, 3);
    assert.equal(updated.variants[0]?.price, 27_000_00);
    const stockToken = sellerProductStockToken(updatedPage, created.product.id, variant.id, 8, publicationSessionId, publicationSecret);
    await submitSellerCatalogueAction(
      db,
      updatedPage,
      new URLSearchParams({ intent: "stock", productId: created.product.id, variantId: variant.id, stock: "8", stockToken }).toString(),
      { sessionId: publicationSessionId, secret: publicationSecret },
    );
    updatedPage = await getSellerCataloguePage(db, { merchant, user: owner });
    updated = updatedPage.items.find((item) => item.product.id === created.product.id);
    assert.equal(updated?.availableForSale, 8);
  });
});

test("seller orders page requires detail review before fulfilment actions", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);

    const html = renderSellerOrdersPage(await getSellerOrdersPage(db, { merchant, user: owner }));

    assert.match(html, /Orders inbox/);
    assert.match(html, new RegExp(checkout.order.orderNumber));
    assert.match(html, /View detail/);
    assert.doesNotMatch(html, /Accept order|Confirm acceptance|name="intent"/);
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
    const acceptanceSessionId = "seller-order-session";
    const acceptanceSecret = "seller-order-acceptance-secret";
    await assert.rejects(
      submitSellerOrderAction(db, page, new URLSearchParams({ intent: "confirm_stock" }).toString()),
      /Confirm acceptance/i,
    );
    assert.equal((await getOrder(db, checkout.order.id)).status, "paid");
    const acceptanceToken = sellerOrderAcceptanceToken(page, acceptanceSessionId, acceptanceSecret);
    const acceptanceHtml = renderSellerOrderDetailPage(page, undefined, "csrf", acceptanceToken);
    assert.match(acceptanceHtml, new RegExp(`Review ${checkout.order.items[0]!.titleSnapshot} before accepting it\\.`));
    assert.match(acceptanceHtml, new RegExp(`Accept ${checkout.order.items[0]!.titleSnapshot} and start preparing it\\?`));
    assert.match(acceptanceHtml, /Confirm acceptance/);
    assert.match(acceptanceHtml, /Current courier handoff/);
    assert.match(acceptanceHtml, /Update handoff/);
    assert.match(acceptanceHtml, /Not now/);
    await submitSellerOrderAction(
      db,
      page,
      new URLSearchParams({ intent: "confirm_stock", acceptanceToken }).toString(),
      undefined,
      undefined,
      undefined,
      { sessionId: acceptanceSessionId, secret: acceptanceSecret },
    );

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
    await assert.rejects(
      submitSellerOrderAction(db, page, new URLSearchParams({ intent: "confirm_dispatch" }).toString()),
      /Confirm dispatch/i,
    );
    assert.equal(await shipmentForOrder(db, checkout.order.id), undefined);
    const dispatchSessionId = "seller-dispatch-session";
    const dispatchSecret = "seller-dispatch-secret";
    const dispatchToken = sellerOrderDispatchToken(page, dispatchSessionId, dispatchSecret);
    const logisticsProvider: LogisticsProvider = {
      name: "mock",
      quoteShipment() { assert.fail("Rejected dispatch reached the courier"); },
      createShipment() { assert.fail("Rejected dispatch booked a courier"); },
      parseTrackingWebhook() { assert.fail("Unexpected callback"); },
    };
    const dispatchRows = async () => await db.queryOne(`SELECT
      (SELECT jsonb_agg(o ORDER BY id) FROM orders o) orders,
      (SELECT jsonb_agg(q ORDER BY id) FROM shipment_quotes q) quotes,
      (SELECT jsonb_agg(s ORDER BY id) FROM shipments s) shipments,
      (SELECT jsonb_agg(c ORDER BY id) FROM outbox_commands c) outbox`);
    const unchanged = await dispatchRows();
    const stagingDispatch = { ...testEnv, APP_ENV: "staging" as const, AUTOMATED_COMMERCE_WRITES_ENABLED: true };
    for (const [writes, reason] of [[false, /writes are disabled/], [true, /approved WhatsApp testers/]] as const) {
      await assert.rejects(submitSellerOrderAction(
        db, page, new URLSearchParams({ intent: "confirm_dispatch", dispatchToken }).toString(), logisticsProvider, undefined,
        undefined, { sessionId: dispatchSessionId, secret: dispatchSecret },
        { ...stagingDispatch, CLOSED_BETA_PROVIDER_WRITES_ENABLED: writes },
      ), reason);
      assert.deepEqual(await dispatchRows(), unchanged);
    }
    const approvedPage = page;
    const rollback = new Error("Restore the fixture for the legacy dispatch assertions");
    await assert.rejects(db.transaction(async (tx) => {
      await submitSellerOrderAction(
        tx, approvedPage, new URLSearchParams({ intent: "confirm_dispatch", dispatchToken }).toString(), logisticsProvider, undefined,
        undefined, { sessionId: dispatchSessionId, secret: dispatchSecret },
        { ...stagingDispatch, CLOSED_BETA_PROVIDER_WRITES_ENABLED: true,
          CLOSED_BETA_PHONE_NUMBERS: [owner.phoneNumber], STAGING_ALLOWED_RECIPIENT_PHONES: [owner.phoneNumber] },
      );
      assert.equal(await shipmentForOrder(tx, checkout.order.id), undefined);
      assert.equal((await tx.queryOne<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM outbox_commands WHERE command_type = 'logistics_book'",
      ))?.count, 1);
      throw rollback;
    }), (error: unknown) => error === rollback);
    const dispatchHtml = renderSellerOrderDetailPage(page, undefined, "csrf", undefined, dispatchToken);
    assert.match(dispatchHtml, new RegExp(`Review the delivery details before dispatching ${checkout.order.items[0]!.titleSnapshot}`));
    assert.match(dispatchHtml, /Pickup: 12 Beauty Market Road/);
    assert.match(dispatchHtml, /Delivery:/);
    assert.match(dispatchHtml, /Confirm dispatch/);
    assert.match(dispatchHtml, /Get help/);
    await db.execute("UPDATE shipment_quotes SET updated_at = $1 WHERE id = $2", ["2026-07-22T14:15:00.000Z", page.pendingQuote.id]);
    page = await getSellerOrderDetailPage(db, session, checkout.order.orderNumber);
    assert.ok(page?.pendingQuote);
    await assert.rejects(
      submitSellerOrderAction(
        db,
        page,
        new URLSearchParams({ intent: "confirm_dispatch", dispatchToken }).toString(),
        undefined,
        undefined,
        undefined,
        { sessionId: dispatchSessionId, secret: dispatchSecret },
      ),
      /Confirm dispatch/i,
    );
    assert.equal(await shipmentForOrder(db, checkout.order.id), undefined);
    const refreshedDispatchToken = sellerOrderDispatchToken(page, dispatchSessionId, dispatchSecret);
    assert.notEqual(refreshedDispatchToken, dispatchToken);
    await submitSellerOrderAction(
      db,
      page,
      new URLSearchParams({ intent: "confirm_dispatch", dispatchToken: refreshedDispatchToken }).toString(),
      undefined,
      undefined,
      undefined,
      { sessionId: dispatchSessionId, secret: dispatchSecret },
    );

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

test("seller cannot accept an order until a private courier handoff point is configured", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const owner = await findUserByPhoneNumber(db, fixture.sellerPhone);
    assert.ok(owner);
    const merchant = await merchantForOwner(db, owner.id);
    assert.ok(merchant);
    await db.execute("UPDATE merchants SET pickup_address_id = NULL WHERE id = $1", [merchant.id]);
    const currentMerchant = await getMerchant(db, merchant.id);
    const page = await getSellerOrderDetailPage(db, { merchant: currentMerchant, user: owner }, checkout.order.orderNumber);
    assert.ok(page);

    const html = renderSellerOrderDetailPage(page, undefined, "csrf");
    assert.match(html, /Add a private courier handoff point before accepting this order/);
    assert.match(html, /href="\/seller\/handoff"/);
    assert.throws(() => sellerOrderAcceptanceToken(page, "session", "secret"), /private courier handoff point/i);
    assert.equal((await getOrder(db, checkout.order.id)).status, "paid");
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
    assert.match(html, /available for payout and .* on hold/);
    assert.match(html, />Held</);
    assert.match(html, />Eligible</);
    assert.match(html, />Pending</);
    assert.match(html, />Paid</);
    assert.match(html, />Reversed</);
    assert.match(html, />Disputed</);
    assert.equal(page.balances.eligible > 0, true);
    assert.equal(page.balances.pending > 0, true);
    assert.equal(page.balances.disputed > 0, true);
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
    assert.match(html, /Choose a customer to view their purchase history and available follow-up actions/);
    assert.match(html, /Search customers/);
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
      assert.match(trackingBody, /will not be posted publicly/i);
      assert.match(trackingBody, /data-upload-preview/);
      assert.match(trackingBody, /Uploading securely/);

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
      assert.equal((trackingBody.match(/name="rating"/g) ?? []).length, 5);
      assert.match(trackingBody, /How would you rate this order from 1 to 5/);
      assert.match(trackingBody, />Not now</);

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
    const sent: Array<{ body?: string; buttonText?: string; url?: string }> = [];
    const provider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      sendMessage(message) {
        sent.push({ body: message.body, buttonText: message.interactive?.type === "cta_url" ? message.interactive.buttonText : undefined, url: message.interactive?.type === "cta_url" ? message.interactive.url : undefined });
        return mockWhatsAppProvider.sendMessage(message);
      },
    };
    const server = createAppServer({ db, env: testEnv, whatsappProvider: provider });

    try {
      const baseUrl = await listen(server);
      const claimPage = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/dispute?issue=wrong_item`);
      const claimBody = await claimPage.text();
      assert.match(claimBody, /next=dispute&amp;issue=wrong_item/);
      const claim = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}?next=dispute&issue=wrong_item`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: "+2348090001111" }),
      });
      assert.equal(claim.status, 202);
      const magicLink = new URL(sent.at(-1)?.url ?? "");
      const verified = await fetch(`${baseUrl}${magicLink.pathname}${magicLink.search}`, { redirect: "manual" });
      const buyerCookie = verified.headers.get("set-cookie")?.split(";")[0] ?? "";
      assert.equal(verified.headers.get("location"), `/orders/${checkout.order.orderNumber}/dispute?issue=wrong_item`);
      const intake = await fetch(`${baseUrl}/orders/${checkout.order.orderNumber}/dispute?issue=wrong_item`, { headers: { cookie: buyerCookie } });
      assert.match(await intake.text(), /value="wrong_item" checked/);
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
      assert.match(sent.at(-1)?.body ?? "", /Your case DP-.* is open/);
      assert.match(sent.at(-1)?.body ?? "", /Owner: Neo trust support/);
      assert.match(sent.at(-1)?.body ?? "", /Next update: by/);
      assert.equal(sent.at(-1)?.buttonText, "View case");
      assert.doesNotMatch(sent.at(-1)?.body ?? "", /evidence\.png|\/uploads\//);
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
      assert.match(attentionBody, /Here’s what needs your attention now\./);
      assert.match(attentionBody, /Filter by work type/);
      assert.match(attentionBody, /Open source workflow|Nothing needs seller attention right now/);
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

test("seller catalogue HTTP flow cannot publish until exact final confirmation", async () => {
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
          intent: "create_draft",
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
      assert.equal(response.headers.get("location"), "/seller/catalogue?notice=draft_saved");

      let catalogueResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        headers: { cookie },
      });
      let body = await catalogueResponse.text();
      const product = await db.queryOne<{ id: string; status: string }>("SELECT id, status FROM products WHERE title = $1", ["Ankara Maxi Dress"]);

      assert.equal(catalogueResponse.status, 200);
      assert.equal(product?.status, "draft");
      assert.match(body, /Ankara Maxi Dress/);
      assert.match(body, /Listing helper/);

      const reviewResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "review_publish", productId: product!.id }),
        redirect: "manual",
      });
      const reviewBody = await reviewResponse.text();
      const publicationToken = reviewBody.match(/name="publicationToken" value="([^"]+)"/)?.[1];
      assert.equal(reviewResponse.status, 200);
      assert.ok(publicationToken);
      assert.match(reviewBody, /Publish Ankara Maxi Dress at ₦25,000 with 3 available\?/);
      assert.match(reviewBody, /Confirm publish/);
      assert.equal((await getProduct(db, product!.id)).status, "draft");

      const publishResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "publish", productId: product!.id, publicationToken }),
        redirect: "manual",
      });
      assert.equal(publishResponse.status, 303);
      assert.equal((await getProduct(db, product!.id)).status, "published");

      catalogueResponse = await fetch(`${baseUrl}/seller/catalogue`, { headers: { cookie } });
      body = await catalogueResponse.text();
      assert.match(body, /Published/);

      const variant = await db.queryOne<{ id: string }>("SELECT id FROM product_variants WHERE product_id = $1", [product!.id]);
      const unsafeStock = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "stock", productId: product!.id, variantId: variant!.id, stock: "7" }),
      });
      assert.equal(unsafeStock.status, 400);
      assert.equal((await getProductVariant(db, variant!.id)).quantityAvailable, 3);
      const stockReview = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "review_stock", productId: product!.id, variantId: variant!.id, stock: "7" }),
      });
      const stockReviewBody = await stockReview.text();
      const stockToken = stockReviewBody.match(/name="stockToken" value="([^"]+)"/)?.[1];
      assert.equal(stockReview.status, 200);
      assert.ok(stockToken);
      assert.match(stockReviewBody, /Change Ankara Maxi Dress stock from 3 to 7\?/);
      assert.match(stockReviewBody, /Buyer availability changes only after you confirm this exact quantity/);
      assert.equal((await getProductVariant(db, variant!.id)).quantityAvailable, 3);
      const confirmedStock = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "stock", productId: product!.id, variantId: variant!.id, stock: "7", stockToken }),
        redirect: "manual",
      });
      assert.equal(confirmedStock.status, 303);
      assert.equal((await getProductVariant(db, variant!.id)).quantityAvailable, 7);

      const unsafeHide = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "hide", productId: product!.id }),
      });
      assert.equal(unsafeHide.status, 400);
      assert.equal((await getProduct(db, product!.id)).status, "published");
      const hideReview = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "review_hide", productId: product!.id }),
      });
      const hideReviewBody = await hideReview.text();
      const visibilityToken = hideReviewBody.match(/name="visibilityToken" value="([^"]+)"/)?.[1];
      assert.equal(hideReview.status, 200);
      assert.ok(visibilityToken);
      assert.match(hideReviewBody, /Hide Ankara Maxi Dress from buyers\?/);
      assert.match(hideReviewBody, /without deleting the draft or changing stock/);
      const hidden = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "hide", productId: product!.id, visibilityToken }),
        redirect: "manual",
      });
      assert.equal(hidden.status, 303);
      assert.equal((await getProduct(db, product!.id)).status, "hidden");
    } finally {
      await close(server);
    }
  });
});

test("seller existing-shop HTTP flow authorizes, previews with zero writes, and imports drafts only after confirmation", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    let revokeCalls = 0;
    const provider: SellerCatalogImportProvider = {
      name: "mock",
      async authorize(input) {
        return {
          accessToken: "test-meta-catalog-token",
          businessId: input.businessId,
          businessName: "Ada Meta Business",
          whatsappBusinessAccountId: input.whatsappBusinessAccountId,
          catalogs: [{ id: "catalog-ada", name: "Ada Existing Catalog", productCount: 3 }],
        };
      },
      async listItems() {
        return [
          {
            id: "meta-ready",
            retailerId: "META-READY",
            title: "Imported Ready Dress",
            description: "Ready catalog item.",
            category: "fashion",
            imageUrl: "https://example.com/ready.jpg",
            priceMinor: 2_500_000,
            currency: "NGN",
            inventory: 3,
            availability: "in stock",
          },
          {
            id: "meta-review",
            retailerId: "META-REVIEW",
            title: "Imported Review Dress",
            priceMinor: 2_000_000,
            currency: "NGN",
          },
          {
            id: "meta-rejected",
            retailerId: "META-REJECTED",
            title: "Imported Dollar Dress",
            priceMinor: 10_000,
            currency: "USD",
          },
        ];
      },
      async revokeAccess() {
        revokeCalls += 1;
      },
    };
    const env: RuntimeEnv = {
      ...testEnv,
      SELLER_CATALOG_IMPORT_ENABLED: true,
      META_APP_ID: "meta-app-id",
      META_APP_SECRET: "meta-app-secret",
      META_EMBEDDED_SIGNUP_CONFIG_ID: "embedded-signup-config",
    };
    const server = createAppServer({ db, env, sellerCatalogImportProvider: provider });

    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const initial = await db.queryOne<{ products: number; published: number }>(
        "SELECT COUNT(*) AS products, COUNT(*) FILTER (WHERE status = 'published') AS published FROM products",
      );
      const entry = await fetch(`${baseUrl}/seller/catalogue/connect`, { headers: { cookie } });
      const entryBody = await entry.text();
      const csrfToken = extractCsrfToken(entryBody);
      assert.equal(entry.status, 200);
      assert.match(entryBody, /Bring an authorized Meta catalog into Neo/);
      assert.match(entryBody, /Continue with Meta/);
      assert.match(entryBody, /browser never receives or stores the resulting access token/i);

      const authorized = await fetch(`${baseUrl}/seller/catalogue/connect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          csrfToken,
          intent: "authorize_meta",
          authorizationCode: "embedded-code",
          businessId: "business-ada",
          whatsappBusinessAccountId: "waba-ada",
        }),
        redirect: "manual",
      });
      assert.equal(authorized.status, 303);
      assert.equal(authorized.headers.get("location"), "/seller/catalogue/connect?notice=authorized");

      const authorizedPage = await fetch(`${baseUrl}/seller/catalogue/connect`, { headers: { cookie } });
      const authorizedBody = await authorizedPage.text();
      assert.match(authorizedBody, /Ada Meta Business/);
      assert.match(authorizedBody, /Ada Existing Catalog/);
      const authorizedCsrf = extractCsrfToken(authorizedBody);
      const previewed = await fetch(`${baseUrl}/seller/catalogue/connect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          csrfToken: authorizedCsrf,
          intent: "preview_import",
          catalogId: "catalog-ada",
        }),
        redirect: "manual",
      });
      assert.equal(previewed.status, 303);
      assert.equal(previewed.headers.get("location"), "/seller/catalogue/connect?notice=preview");
      assert.deepEqual(
        await db.queryOne<{ products: number; published: number }>(
          "SELECT COUNT(*) AS products, COUNT(*) FILTER (WHERE status = 'published') AS published FROM products",
        ),
        initial,
      );

      const previewPage = await fetch(`${baseUrl}/seller/catalogue/connect`, { headers: { cookie } });
      const previewBody = await previewPage.text();
      const previewCsrf = extractCsrfToken(previewBody);
      const importId = previewBody.match(/name="importId" value="([^"]+)"/)?.[1];
      const previewDigest = previewBody.match(/name="previewDigest" value="([^"]+)"/)?.[1];
      assert.ok(importId);
      assert.ok(previewDigest);
      assert.match(previewBody, /Exact import preview/);
      assert.match(previewBody, /Imported Ready Dress/);
      assert.match(previewBody, /Imported Review Dress/);
      assert.match(previewBody, /Imported Dollar Dress/);
      assert.match(previewBody, /Import 2 as drafts/);
      assert.match(previewBody, /No Neo product, publication, or stock change has happened yet/);

      const missingConfirmation = await fetch(`${baseUrl}/seller/catalogue/connect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken: previewCsrf, intent: "confirm_import", importId }),
      });
      assert.equal(missingConfirmation.status, 400);
      assert.deepEqual(
        await db.queryOne<{ products: number; published: number }>(
          "SELECT COUNT(*) AS products, COUNT(*) FILTER (WHERE status = 'published') AS published FROM products",
        ),
        initial,
      );

      const confirmed = await fetch(`${baseUrl}/seller/catalogue/connect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          csrfToken: previewCsrf,
          intent: "confirm_import",
          importId,
          previewDigest,
        }),
        redirect: "manual",
      });
      assert.equal(confirmed.status, 303);
      assert.equal(confirmed.headers.get("location"), "/seller/catalogue/connect?notice=imported");
      const after = await db.queryOne<{ products: number; drafts: number; published: number }>(
        "SELECT COUNT(*) AS products, COUNT(*) FILTER (WHERE status = 'draft') AS drafts, COUNT(*) FILTER (WHERE status = 'published') AS published FROM products",
      );
      assert.equal(Number(after?.products), Number(initial?.products) + 2);
      assert.equal(Number(after?.drafts), 2);
      assert.equal(Number(after?.published), Number(initial?.published));

      const connectedPage = await fetch(`${baseUrl}/seller/catalogue/connect`, { headers: { cookie } });
      const connectedBody = await connectedPage.text();
      const connectedCsrf = extractCsrfToken(connectedBody);
      assert.match(connectedBody, /Disconnect Meta business/);
      const directDisconnect = await fetch(`${baseUrl}/seller/catalogue/connect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken: connectedCsrf, intent: "disconnect_meta" }),
      });
      assert.equal(directDisconnect.status, 400);
      assert.equal(
        (await db.queryOne<{ status: string }>("SELECT status FROM seller_catalog_connections"))?.status,
        "connected",
      );

      const disconnectReview = await fetch(`${baseUrl}/seller/catalogue/connect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken: connectedCsrf, intent: "review_disconnect_meta" }),
      });
      const disconnectReviewBody = await disconnectReview.text();
      const disconnectToken = disconnectReviewBody.match(/name="disconnectToken" value="([^"]+)"/)?.[1];
      assert.equal(disconnectReview.status, 200);
      assert.ok(disconnectToken);
      assert.match(disconnectReviewBody, /permanently purge the stored access token/i);
      assert.equal(revokeCalls, 0);

      const disconnected = await fetch(`${baseUrl}/seller/catalogue/connect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({
          csrfToken: connectedCsrf,
          intent: "disconnect_meta",
          disconnectToken,
        }),
        redirect: "manual",
      });
      assert.equal(disconnected.status, 303);
      assert.equal(disconnected.headers.get("location"), "/seller/catalogue/connect?notice=disconnected");
      assert.equal(revokeCalls, 1);
      assert.deepEqual(
        await db.queryOne<{ access_token_encrypted: string | null; access_token_hash: string | null; status: string }>(
          "SELECT access_token_encrypted, access_token_hash, status FROM seller_catalog_connections",
        ),
        { access_token_encrypted: null, access_token_hash: null, status: "revoked" },
      );
      const disconnectedPage = await fetch(`${baseUrl}/seller/catalogue/connect?notice=disconnected`, { headers: { cookie } });
      const disconnectedBody = await disconnectedPage.text();
      assert.match(disconnectedBody, /Meta business disconnected/i);
      assert.match(disconnectedBody, /Neo purged the stored access token/i);
    } finally {
      await close(server);
    }
  });
});

test("seller existing-shop HTTP flow stays unavailable while production activation is off", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const server = createAppServer({ db, env: testEnv });
    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const response = await fetch(`${baseUrl}/seller/catalogue/connect`, { headers: { cookie } });

      assert.equal(response.status, 404);
      assert.match(await response.text(), /not enabled for this rollout/i);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM seller_catalog_connections"))?.count, 0);
    } finally {
      await close(server);
    }
  });
});

test("seller catalog handoff consumes the owner-bound WhatsApp link and returns to the protected connection page", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const challenge = await createSellerAuthChallenge(db, fixture.sellerPhone);
    const env: RuntimeEnv = {
      ...testEnv,
      SELLER_CATALOG_IMPORT_ENABLED: true,
      META_APP_ID: "meta-app-id",
      META_APP_SECRET: "meta-app-secret",
      META_EMBEDDED_SIGNUP_CONFIG_ID: "embedded-signup-config",
    };
    const server = createAppServer({ db, env });
    try {
      const baseUrl = await listen(server);
      const verified = await fetch(`${baseUrl}${sellerVerifyPath(challenge, { returnTo: "/seller/catalogue/connect" })}`, {
        redirect: "manual",
      });
      const cookie = verified.headers.get("set-cookie")?.split(";")[0];
      assert.equal(verified.status, 303);
      assert.equal(verified.headers.get("location"), "/seller/catalogue/connect");
      assert.ok(cookie);

      const page = await fetch(`${baseUrl}/seller/catalogue/connect`, { headers: { cookie } });
      const body = await page.text();
      assert.equal(page.status, 200);
      assert.match(body, /Bring an authorized Meta catalog into Neo/);

      const replay = await fetch(`${baseUrl}${sellerVerifyPath(challenge, { returnTo: "/seller/catalogue/connect" })}`, {
        redirect: "manual",
      });
      assert.equal(replay.status, 400);
      assert.match(await replay.text(), /invalid or expired/i);
    } finally {
      await close(server);
    }
  });
});

test("seller product photos preview privately and become public only with the published listing", async () => {
  await withWebDbAsync(async (db) => {
    const fixture = await createStoreFixture(db);
    const objects = new Map<string, Buffer>();
    const server = createAppServer({
      db,
      env: testEnv,
      uploadStorage: {
        async get(key) { const value = objects.get(key); if (!value) throw new Error("missing object"); return value; },
        async put(key, file) { objects.set(key, file.data); },
        async remove(key) { objects.delete(key); },
      },
    });

    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const csrfToken = await csrfTokenForPath(baseUrl, "/seller/catalogue", cookie);
      const createResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { cookie },
        body: sellerProductPhotoForm(csrfToken, "create_draft", { title: "Photo Ankara Dress", sku: "PHOTO-ANK-1", photo: PNG_BYTES }),
        redirect: "manual",
      });
      const created = await db.queryOne<{ id: string; images_json: string }>("SELECT id, images_json FROM products WHERE title = $1", ["Photo Ankara Dress"]);
      const firstPath = created ? (JSON.parse(created.images_json) as string[])[0] : undefined;
      assert.equal(createResponse.status, 303);
      assert.equal(createResponse.headers.get("location"), "/seller/catalogue?notice=photo_added");
      assert.match(firstPath ?? "", /^\/product-images\/[0-9a-f-]{36}$/);

      const publicBeforePublish = await fetch(`${baseUrl}${firstPath}`);
      const sellerPreview = await fetch(`${baseUrl}${firstPath!.replace("/product-images/", "/seller/catalogue/images/")}`, { headers: { cookie } });
      const catalogueBody = await (await fetch(`${baseUrl}/seller/catalogue?notice=photo_added`, { headers: { cookie } })).text();
      assert.equal(publicBeforePublish.status, 404);
      assert.equal(sellerPreview.status, 200);
      assert.deepEqual(Buffer.from(await sellerPreview.arrayBuffer()), PNG_BYTES);
      assert.match(catalogueBody, /Photo uploaded\. This is the current primary image\./);
      assert.match(catalogueBody, /Current primary image\./);
      assert.match(catalogueBody, /Replace photo/);
      assert.match(catalogueBody, /Remove current photo when saving/);

      const page = await getSellerCataloguePage(db, {
        merchant: (await merchantForOwner(db, fixture.ownerId))!,
        user: (await findUserByPhoneNumber(db, fixture.sellerPhone))!,
      });
      const item = page.items.find((candidate) => candidate.product.id === created!.id)!;
      const replaceResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { cookie },
        body: sellerProductPhotoForm(csrfToken, "save", {
          title: item.product.title,
          productId: item.product.id,
          variantId: item.variants[0]!.id,
          sku: item.variants[0]!.sku,
          photo: PNG_BYTES,
        }),
        redirect: "manual",
      });
      const replaced = await getProduct(db, created!.id);
      const secondPath = replaced.images[0];
      assert.equal(replaceResponse.headers.get("location"), "/seller/catalogue?notice=photo_added");
      assert.notEqual(secondPath, firstPath);
      assert.equal(await findPrivateUpload(db, productImageIdFromPath(firstPath!)!), undefined);

      const reviewResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "review_publish", productId: created!.id }),
      });
      const token = (await reviewResponse.text()).match(/name="publicationToken" value="([^"]+)"/)?.[1];
      assert.ok(token);
      await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "publish", productId: created!.id, publicationToken: token }),
      });
      const publicAfterPublish = await fetch(`${baseUrl}${secondPath}`);
      assert.equal(publicAfterPublish.status, 200);
      assert.deepEqual(Buffer.from(await publicAfterPublish.arrayBuffer()), PNG_BYTES);

      const removeResponse = await fetch(`${baseUrl}/seller/catalogue`, {
        method: "POST",
        headers: { cookie },
        body: sellerProductPhotoForm(csrfToken, "save", {
          title: item.product.title,
          productId: item.product.id,
          variantId: item.variants[0]!.id,
          sku: item.variants[0]!.sku,
          removePhoto: true,
        }),
        redirect: "manual",
      });
      assert.equal(removeResponse.headers.get("location"), "/seller/catalogue?notice=photo_removed");
      assert.deepEqual((await getProduct(db, created!.id)).images, []);
      assert.equal((await fetch(`${baseUrl}${secondPath}`)).status, 404);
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
      assert.match(inboxBody, new RegExp(checkout.order.items[0]!.titleSnapshot));
      assert.match(inboxBody, /View detail/);
      assert.doesNotMatch(inboxBody, /Accept order|Confirm acceptance/);
      const detailReview = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, { headers: { cookie } });
      const detailReviewBody = await detailReview.text();
      const csrfToken = extractCsrfToken(detailReviewBody);
      assert.match(detailReviewBody, /Accept order/);

      const acceptanceReview = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "accept_order" }),
        redirect: "manual",
      });
      const acceptanceBody = await acceptanceReview.text();
      const acceptanceToken = acceptanceBody.match(/name="acceptanceToken" value="([^"]+)"/)?.[1];
      assert.equal(acceptanceReview.status, 200);
      assert.ok(acceptanceToken);
      assert.match(acceptanceBody, new RegExp(`Accept ${checkout.order.items[0]!.titleSnapshot} and start preparing it\\?`));
      assert.match(acceptanceBody, /Confirm acceptance/);
      assert.match(acceptanceBody, /Current courier handoff/);
      assert.match(acceptanceBody, /Update handoff/);
      assert.match(acceptanceBody, /Not now/);
      assert.equal((await getOrder(db, checkout.order.id)).status, "paid");

      const accepted = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "confirm_stock", acceptanceToken }),
        redirect: "manual",
      });
      assert.equal(accepted.status, 303);

      const preparing = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "mark_preparing" }),
        redirect: "manual",
      });
      assert.equal(preparing.status, 303);
      const preparingBody = await (await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, { headers: { cookie } })).text();
      assert.match(preparingBody, new RegExp(`${checkout.order.items[0]!.titleSnapshot} is being prepared\. Mark it ready only when it is packed\.`));
      assert.match(preparingBody, /Fulfilment progress/);
      assert.match(preparingBody, /value="mark_ready"/);
      assert.doesNotMatch(preparingBody, /value="confirm_dispatch"/);

      for (const intent of ["mark_ready", "request_dispatch"]) {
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

      const dispatchReview = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, { headers: { cookie } });
      const dispatchReviewBody = await dispatchReview.text();
      const dispatchToken = dispatchReviewBody.match(/name="dispatchToken" value="([^"]+)"/)?.[1];
      assert.ok(dispatchToken);
      assert.match(dispatchReviewBody, new RegExp(`Review the delivery details before dispatching ${checkout.order.items[0]!.titleSnapshot}`));
      assert.match(dispatchReviewBody, /Pickup:/);
      assert.match(dispatchReviewBody, /Delivery:/);
      const unprotectedDispatch = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "confirm_dispatch" }),
      });
      assert.equal(unprotectedDispatch.status, 400);
      assert.equal(await shipmentForOrder(db, checkout.order.id), undefined);
      const confirmedDispatch = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "confirm_dispatch", dispatchToken }),
        redirect: "manual",
      });
      assert.equal(confirmedDispatch.status, 303);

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

test("concurrent dispatch confirmations book the provider exactly once", async (t) => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      return { promise, resolve };
    }

    const bookingStarted = deferred();
    const releaseBooking = deferred();
    let bookingCalls = 0;
    const provider: LogisticsProvider = {
      name: "mock",
      quoteShipment: (request) => ({ providerReference: "concurrent-quote", fee: 250_000, currency: request.currency, promisedDeliveryWindow: "Today" }),
      async createShipment(request) {
        bookingCalls += 1;
        bookingStarted.resolve();
        await releaseBooking.promise;
        return { providerReference: "concurrent-booking", trackingNumber: "MOCK-CONCURRENT", status: "booked", quotedFee: request.quote.fee, promisedDeliveryWindow: request.quote.promisedDeliveryWindow };
      },
      parseTrackingWebhook: () => { throw new Error("Not used"); },
    };
    const server = createAppServer({ db, env: testEnv, logisticsProvider: provider });
    try {
      const baseUrl = await listen(server);
      const cookie = await sellerCookieFor(db, baseUrl, fixture.sellerPhone);
      const csrfToken = await csrfTokenForPath(baseUrl, `/seller/orders/${checkout.order.orderNumber}`, cookie);
      const acceptance = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "accept_order" }),
      });
      assert.equal(acceptance.status, 200);
      const acceptanceBody = await acceptance.text();
      const acceptanceToken = acceptanceBody.match(/name="acceptanceToken" value="([^"]+)"/)?.[1];
      assert.ok(acceptanceToken);
      const accepted = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, intent: "confirm_stock", acceptanceToken }),
        redirect: "manual",
      });
      assert.equal(accepted.status, 303);
      for (const intent of ["mark_preparing", "mark_ready", "request_dispatch"]) {
        const response = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent }), redirect: "manual" });
        assert.equal(response.status, 303);
      }
      const dispatchPage = await fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, { headers: { cookie } });
      const dispatchToken = (await dispatchPage.text()).match(/name="dispatchToken" value="([^"]+)"/)?.[1];
      assert.ok(dispatchToken);
      const signal = AbortSignal.timeout(15_000);
      const confirm = () => fetch(`${baseUrl}/seller/orders/${checkout.order.orderNumber}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "confirm_dispatch", dispatchToken }), redirect: "manual", signal });
      const firstConfirmation = confirm();
      await Promise.race([
        bookingStarted.promise,
        firstConfirmation.then((response) => assert.fail(`First confirmation returned ${response.status} before booking started.`)),
      ]);

      const secondBookingLookup = deferred();
      const queryOne = db.queryOne.bind(db);
      let readBookingQuote = false;
      let sawMissingShipment = false;
      let startedSeparateBooking = false;
      const bookingLookup = t.mock.method(db, "queryOne", async <T extends Record<string, unknown>>(sql: string, params?: unknown[]) => {
        // A new booking begins by reading the order again.
        if (sawMissingShipment && sql === "SELECT * FROM orders WHERE id = $1" && params?.[0] === checkout.order.id) {
          startedSeparateBooking = true;
        }
        const row = await queryOne<T>(sql, params);
        if (sql === "SELECT * FROM shipment_quotes WHERE id = $1" && row?.order_id === checkout.order.id) {
          readBookingQuote = true;
        } else if (readBookingQuote && sql === "SELECT * FROM shipments WHERE order_id = $1" && params?.[0] === checkout.order.id && !row) {
          // Let the second confirmation join the in-flight booking after its last database read.
          sawMissingShipment = true;
          setImmediate(secondBookingLookup.resolve);
        }
        return row;
      });

      const secondConfirmation = confirm();
      await Promise.race([
        secondBookingLookup.promise,
        secondConfirmation.then((response) => assert.fail(`Second confirmation returned ${response.status} before reaching the booking.`)),
      ]);
      bookingLookup.mock.restore();
      assert.equal(startedSeparateBooking, false, "Second confirmation started a separate booking.");
      releaseBooking.resolve();

      const [first, second] = await Promise.all([firstConfirmation, secondConfirmation]);
      assert.equal(first.status, 303);
      assert.equal(second.status, 303);
      assert.equal(bookingCalls, 1);
      assert.equal((await shipmentForOrder(db, checkout.order.id))?.trackingNumber, "MOCK-CONCURRENT");
    } finally {
      releaseBooking.resolve();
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
      assert.match(body, /View details/);
      assert.match(body, /Bank details are managed with Neo support/);

      const pendingFilter = await fetch(`${baseUrl}/seller/payouts?status=pending`, { headers: { cookie } });
      const pendingFilterBody = await pendingFilter.text();
      assert.equal(pendingFilter.status, 200);
      assert.match(pendingFilterBody, new RegExp(checkout.order.orderNumber));
      assert.match(pendingFilterBody, /class="active" href="\/seller\/payouts\?status=pending/);

      const paidFilter = await fetch(`${baseUrl}/seller/payouts?status=paid`, { headers: { cookie } });
      assert.doesNotMatch(await paidFilter.text(), new RegExp(checkout.order.orderNumber));
    } finally {
      await close(server);
    }
  });
});

test("seller reviews and confirms an exact protected payout before one outbox command, then follows its status", async () => {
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
      assert.match(pageBody, /Request payout/);
      assert.match(pageBody, />Held</);
      assert.match(pageBody, />Eligible</);
      assert.match(pageBody, />Pending</);
      assert.match(pageBody, />Paid</);
      assert.match(pageBody, />Reversed</);
      assert.match(pageBody, />Disputed</);

      const direct = await fetch(`${baseUrl}/seller/payouts`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, payoutId: payout.id }) });
      assert.equal(direct.status, 400);
      assert.match(await direct.text(), /Review the exact recipient and amount/);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts WHERE payout_id = $1", [payout.id]))?.count, 0);

      const review = await fetch(`${baseUrl}/seller/payouts`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "review_payout", payoutId: payout.id }) });
      const reviewBody = await review.text();
      const confirmationToken = reviewBody.match(/name="payoutConfirmationToken" value="([^"]+)"/)?.[1];
      assert.equal(review.status, 200);
      assert.ok(confirmationToken);
      assert.match(reviewBody, /Protected payout confirmation/);
      assert.match(reviewBody, /Send .* to .* ••••\d{4}\?/);
      assert.match(reviewBody, /Fee deducted from payout/);
      assert.match(reviewBody, /Eligible balance after completion/);
      assert.match(reviewBody, /Confirm payout/);
      assert.match(reviewBody, />Cancel</);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts WHERE payout_id = $1", [payout.id]))?.count, 0);

      const tampered = await fetch(`${baseUrl}/seller/payouts`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "confirm_payout", payoutId: payout.id, payoutConfirmationToken: `${confirmationToken}tampered` }) });
      assert.equal(tampered.status, 400);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts WHERE payout_id = $1", [payout.id]))?.count, 0);

      await db.execute("UPDATE payouts SET updated_at = $1 WHERE id = $2", ["2026-07-22T12:34:56.000Z", payout.id]);
      const stale = await fetch(`${baseUrl}/seller/payouts`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "confirm_payout", payoutId: payout.id, payoutConfirmationToken: confirmationToken }) });
      assert.equal(stale.status, 400);
      assert.match(await stale.text(), /Review the exact recipient and amount/);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts WHERE payout_id = $1", [payout.id]))?.count, 0);

      const refreshedReview = await fetch(`${baseUrl}/seller/payouts`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "review_payout", payoutId: payout.id }) });
      const refreshedReviewBody = await refreshedReview.text();
      const refreshedConfirmationToken = refreshedReviewBody.match(/name="payoutConfirmationToken" value="([^"]+)"/)?.[1];
      assert.equal(refreshedReview.status, 200);
      assert.ok(refreshedConfirmationToken);
      assert.notEqual(refreshedConfirmationToken, confirmationToken);

      const cancelled = await fetch(`${baseUrl}/seller/payouts`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "cancel_payout" }), redirect: "manual" });
      assert.equal(cancelled.status, 303);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts WHERE payout_id = $1", [payout.id]))?.count, 0);

      const queued = await fetch(`${baseUrl}/seller/payouts`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, intent: "confirm_payout", payoutId: payout.id, payoutConfirmationToken: refreshedConfirmationToken }), redirect: "manual" });
      assert.equal(queued.status, 303);
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM payout_transfer_attempts WHERE payout_id = $1", [payout.id]))?.status, "queued");
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM outbox_commands WHERE command_type = 'payout_transfer' AND aggregate_id = $1", [payout.id]))?.status, "pending");

      const statusPage = await fetch(`${baseUrl}/seller/payouts`, { headers: { cookie } });
      const statusBody = await statusPage.text();
      assert.match(statusBody, /Payout submitted\. Don’t request it again/);
      assert.match(statusBody, /View status/);
      assert.match(statusBody, /Get help/);
      assert.doesNotMatch(statusBody, /Request payout/);

      await db.execute("UPDATE payout_transfer_attempts SET status = 'reconciling', failure_reason = 'Awaiting provider evidence.', updated_at = $1 WHERE payout_id = $2", ["2026-07-22T13:00:00.000Z", payout.id]);
      const checkingPage = await fetch(`${baseUrl}/seller/payouts`, { headers: { cookie } });
      const checkingBody = await checkingPage.text();
      assert.match(checkingBody, /We’re checking this payout\. Don’t request it again\./);
      assert.match(checkingBody, />Checking</);
      assert.doesNotMatch(checkingBody, /Request payout/);
      await db.execute("UPDATE payout_transfer_attempts SET status = 'queued', failure_reason = NULL, updated_at = created_at WHERE payout_id = $1", [payout.id]);

      const claim = await fetch(`${baseUrl}/admin/claim`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phoneNumber: admin.phoneNumber }) });
      assert.equal(claim.status, 202);
      const adminCookie = await adminCookieFor(db, baseUrl);
      const operations = await fetch(`${baseUrl}/admin/payout-execution`, { headers: { cookie: adminCookie } });
      const operationsBody = await operations.text();
      assert.equal(operations.status, 200);
      assert.match(operationsBody, /Payout transfers/);
      assert.match(operationsBody, /Queued/);
      assert.match(operationsBody, /Nothing here sends money/);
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
      assert.match(await unauthenticated.text(), /Sign in to Neo admin/);
      const page = await fetch(`${baseUrl}/admin/financial-reconciliation`, { headers: { cookie } });
      const pageBody = await page.text();
      assert.equal(page.status, 200);
      assert.match(pageBody, /Financial reconciliation/);
      assert.match(pageBody, /Critical/);
      assert.match(pageBody, /Paystack/);
      assert.match(pageBody, /movement NGN 0\.01/);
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
      const resolved = await reviewedFetch(`${baseUrl}/admin/financial-reconciliation`, {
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
      const reviewBody = await (await fetch(`${baseUrl}/seller/payout-account`, { headers: { cookie } })).text();
      assert.match(reviewBody, /We found this account name: <strong>NEO TEST MERCHANT<\/strong>\. Is this your account\?/);
      assert.match(reviewBody, />Yes, confirm</);
      assert.match(reviewBody, />No, change it</);
      assert.match(reviewBody, />Cancel</);
      assert.doesNotMatch(reviewBody, /0123456789/);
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
      assert.match(queueBody, /Payout accounts/);
      assert.match(queueBody, /ending 4242/);
      assert.doesNotMatch(queueBody, /RCP_mock/);
      const decision = await reviewedFetch(`${baseUrl}/admin/payout-verification`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: adminCookie }, body: new URLSearchParams({ csrfToken: adminCsrf, attemptId: attempt.id, ownerType: "merchant", ownerId: fixture.merchantId, decision: "approve", notes: "Hosted result, ownership, and risk state reviewed." }), redirect: "manual" });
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
      assert.match(pageBody, /Choose a customer to view their purchase history and available follow-up actions/);
      assert.match(pageBody, new RegExp(checkout.order.orderNumber));
      const csrfToken = extractCsrfToken(pageBody);

      await setBuyerNotificationConsent(db, { buyerId: buyer.id, purpose: "checkout_reminder", granted: false, templateName: "seller-payment-reminder", templateVersion: "v1" });
      const optedOutResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ intent: "review_follow_up", buyerId: buyer.id, csrfToken, template: "payment_reminder" }),
      });
      assert.equal(optedOutResponse.status, 400);
      assert.match(await optedOutResponse.text(), /This customer has opted out of follow-up messages/);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE aggregate_type = 'seller_customer'"))?.count, 0);
      await setBuyerNotificationConsent(db, { buyerId: buyer.id, purpose: "checkout_reminder", granted: true, templateName: "seller-payment-reminder", templateVersion: "v1" });

      const bypassResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ intent: "confirm_follow_up", buyerId: buyer.id, csrfToken, template: "payment_reminder" }),
      });
      assert.equal(bypassResponse.status, 400);
      assert.match(await bypassResponse.text(), /Review the exact recipient and message, then use Confirm send/);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE aggregate_type = 'seller_customer'"))?.count, 0);

      const reviewResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({ intent: "review_follow_up", buyerId: buyer.id, csrfToken, template: "payment_reminder" }),
      });
      const reviewBody = await reviewResponse.text();
      const followUpToken = reviewBody.match(/name="followUpToken" value="([^"]+)"/)?.[1];
      assert.equal(reviewResponse.status, 200);
      assert.ok(followUpToken);
      assert.match(reviewBody, /Review the recipient and message before sending/);
      assert.match(reviewBody, /Confirm send/);
      assert.match(reviewBody, /Edit/);
      assert.match(reviewBody, /Cancel/);
      assert.match(reviewBody, /Opt-out state/);
      assert.match(reviewBody, /Not opted out/);
      assert.match(reviewBody, new RegExp(checkout.order.orderNumber));
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE aggregate_type = 'seller_customer'"))?.count, 0);

      const tamperedResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ intent: "confirm_follow_up", buyerId: buyer.id, csrfToken, template: "payment_reminder", followUpToken: `${followUpToken}tampered` }),
      });
      assert.equal(tamperedResponse.status, 400);
      assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE aggregate_type = 'seller_customer'"))?.count, 0);

      const sendResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({ intent: "confirm_follow_up", buyerId: buyer.id, csrfToken, template: "payment_reminder", followUpToken }),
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
          metaMessages.push(JSON.parse(await new Response(init?.body).text()));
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
      const metaMessagesBeforeReview = metaMessages.length;
      const reviewResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({ intent: "review_follow_up", buyerId: buyer.id, csrfToken, template: "payment_reminder" }),
      });
      const reviewBody = await reviewResponse.text();
      const followUpToken = reviewBody.match(/name="followUpToken" value="([^"]+)"/)?.[1];
      assert.equal(reviewResponse.status, 200);
      assert.ok(followUpToken);
      assert.equal(metaMessages.length, metaMessagesBeforeReview);

      const sendResponse = await fetch(`${baseUrl}/seller/customers`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({ intent: "confirm_follow_up", buyerId: buyer.id, csrfToken, template: "payment_reminder", followUpToken }),
        redirect: "manual",
      });
      const command = await db.queryOne<{ provider: string; status: string; canonical_payload_json: string }>("SELECT provider, status, canonical_payload_json FROM outbox_commands WHERE aggregate_type = 'seller_customer'");

      assert.equal(sendResponse.status, 303);
      assert.equal(sendResponse.headers.get("location"), "/seller/customers");
      assert.equal(metaMessages.length, metaMessagesBeforeReview);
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
      assert.match(claimBody, /Check WhatsApp/);

      const cookie = await adminCookieFor(db, baseUrl);
      const response = await fetch(`${baseUrl}/admin?q=${encodeURIComponent(checkout.order.orderNumber)}`, {
        headers: { cookie },
      });
      const body = await response.text();

      assert.equal(response.status, 200);
      assert.match(body, /<h1>Overview<\/h1>/);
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
      assert.match(queueBody, /Shop verification/);
      assert.match(queueBody, /Tola Fabrics/);
      const csrfToken = extractCsrfToken(queueBody);

      // Without the review step's confirmation, nothing changes and staff see what would happen.
      const review = await fetch(`${baseUrl}/admin/verification`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, decision: "approve", merchantId: merchant.id, note: "Bank name matches seller profile." }), redirect: "manual" });
      const reviewBody = await review.text();
      assert.equal(review.status, 200);
      assert.match(reviewBody, /Approve Tola Fabrics\?/);
      assert.match(reviewBody, /name="confirmation" value="[^"]+"/);
      assert.equal((await getMerchant(db, merchant.id)).verificationStatus, "pending");

      const decisionResponse = await reviewedFetch(`${baseUrl}/admin/verification`, {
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
      assert.equal(decisionResponse.headers.get("location"), "/admin/verification?done=shop-approve");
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
      const queued = await reviewedFetch(`${baseUrl}/admin/payment-adjustments`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: new URLSearchParams({ csrfToken, paymentId: checkout.payment.id, reason: "Approved by operations" }), redirect: "manual" });
      assert.equal(queued.status, 303);
      assert.equal(queued.headers.get("location"), "/admin/payment-adjustments?done=refund-queued");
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

test("ops admins answer the questions about a payment link that was charged twice", async () => {
  await withWebDbAsync(async (db) => {
    const { checkout } = await createPaidCheckoutFixture(db);
    const { payment } = checkout;
    const webhook = (event: Record<string, unknown>) => processPaymentWebhookEvent(db, { provider: "mock", event: { eventId: randomUUID(), providerReference: payment.providerReference, rawPayload: {}, ...event } as never });
    await db.execute("UPDATE payments SET provider_transaction_id = 'tx-1' WHERE id = $1", [payment.id]);
    await webhook({ status: "confirmed", providerTransactionId: "tx-2" });
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: payment.providerReference, providerCaseReference: "case-1", adjustmentType: "chargeback", amount: payment.amount, currency: "NGN", status: "lost", occurredAt: new Date().toISOString(), rawPayload: {} } });
    await createUser(db, { phoneNumber: "+2348077770302", roles: ["ops_admin"], name: "Refund Operator" });
    const server = createAppServer({ db, env: testEnv, paymentProvider: mockPaymentProvider });
    try {
      const baseUrl = await listen(server);
      await fetch(`${baseUrl}/admin/claim`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phoneNumber: "+2348077770302" }) });
      const cookie = await adminCookieFor(db, baseUrl);
      const read = async () => await (await fetch(`${baseUrl}/admin/payment-adjustments`, { headers: { cookie } })).text();
      const alertId = async (type: string) => (await db.queryOne<{ id: string }>("SELECT id FROM financial_operations_alerts WHERE alert_type = $1 AND status = 'open'", [type]))!.id;
      const body = await read();
      for (const label of ["Count it against the order", "The provider took nothing more", "Leave the order as it is", "Close this alert"]) assert.ok(body.includes(`>${label}</button>`), label);
      assert.ok(body.includes("The order&#39;s own charge is transaction tx-1."));
      const csrfToken = extractCsrfToken(body);
      const answer = (values: Record<string, string>, as = cookie) => fetch(`${baseUrl}/admin/payment-adjustments`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: as }, body: new URLSearchParams({ action: "decide", ...values }), redirect: "manual" });
      const held = await alertId("payment_adjustment_held");
      assert.equal((await answer({ alertId: held, decision: "leave", note: "Second charge." })).status, 403, "a form without the page's token is refused");
      assert.equal((await answer({ csrfToken, alertId: held, decision: "leave", note: "Second charge." }, "")).status, 403);
      assert.equal((await answer({ csrfToken, alertId: held, decision: "refund", note: "Second charge." })).status, 400);
      assert.equal((await answer({ csrfToken, alertId: held, decision: "leave", note: " " })).status, 400, "staff must say what the provider showed");
      assert.equal(await alertId("payment_adjustment_held"), held);
      assert.equal((await answer({ csrfToken, alertId: held, decision: "leave", note: "The case is about tx-2." })).status, 303);
      assert.equal((await answer({ csrfToken, alertId: await alertId("payment_charged_twice"), decision: "close", note: "tx-2 went back." })).status, 303);
      assert.doesNotMatch(await read(), /name="decision"/);
      assert.equal((await getOrder(db, checkout.order.id)).status, "paid");
    } finally {
      await close(server);
    }
  });
});

test("ops admins close an amount that Neo could not count, once and with a note", async () => {
  await withWebDbAsync(async (db) => {
    const { payment } = (await createPaidCheckoutFixture(db)).checkout;
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: payment.providerReference, providerCaseReference: "case-1", adjustmentType: "chargeback", amount: payment.amount, currency: "USD" as "NGN", status: "lost", occurredAt: new Date().toISOString(), rawPayload: {} } });
    await createUser(db, { phoneNumber: "+2348077770303", roles: ["ops_admin"], name: "Refund Operator" });
    await createUser(db, { phoneNumber: "+2348077770304", roles: ["support_admin"], name: "Support" });
    const cookieFor = async (phoneNumber: string) => adminSessionCookie(await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phoneNumber)).token), testEnv.AUTH_SESSION_SECRET!);
    const cookie = await cookieFor("+2348077770303");
    const server = createAppServer({ db, env: testEnv, paymentProvider: mockPaymentProvider });
    try {
      const baseUrl = await listen(server);
      const read = async () => await (await fetch(`${baseUrl}/admin/payment-adjustments`, { headers: { cookie } })).text();
      const isOpen = async () => Boolean(await db.queryOne("SELECT id FROM financial_operations_alerts WHERE alert_type = 'payment_adjustment_conflict' AND status = 'open'"));
      const body = await read();
      assert.match(body, new RegExp(`Payment ${payment.id}\\. Closing says only that a person checked this with the provider\\. It counts no money, changes no balance and sends no payout\\.`));
      assert.match(body, /<textarea name="note" rows="2" required>/);
      assert.match(body, /value="close">I checked it with the provider, close this alert<\/button>/);
      const alertId = /name="alertId" value="([^"]+)"/.exec(body)![1]!, csrfToken = extractCsrfToken(body);
      const send = (values: Record<string, string>, as = cookie) => fetch(`${baseUrl}/admin/payment-adjustments`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: as }, body: new URLSearchParams({ action: "decide", decision: "close", alertId, note: "Checked.", ...values }), redirect: "manual" });
      assert.equal((await send({})).status, 403, "a form without the page's token is refused");
      assert.equal((await send({ csrfToken }, "")).status, 403);
      assert.equal((await send({ csrfToken }, await cookieFor("+2348077770304"))).status, 403);
      assert.equal((await send({ csrfToken, note: " " })).status, 400);
      assert.equal(await isOpen(), true);
      assert.equal((await send({ csrfToken })).status, 303);
      assert.equal(await isOpen(), false);
      const again = await send({ csrfToken });
      assert.equal(again.status, 400);
      assert.match(await again.text(), /This alert is already closed\./);
      assert.doesNotMatch(await read(), /name="decision"/);
    } finally {
      await close(server);
    }
  });
});

test("ops admins read on the page of a link charged twice what a loss of more than what is left does", async () => {
  await withWebDbAsync(async (db) => {
    const { payment, order } = (await createPaidCheckoutFixture(db)).checkout;
    await db.execute("UPDATE payments SET provider_transaction_id = 'tx-1' WHERE id = $1", [payment.id]);
    await processPaymentWebhookEvent(db, { provider: "mock", event: { eventId: randomUUID(), providerReference: payment.providerReference, status: "confirmed", providerTransactionId: "tx-2", rawPayload: {} } });
    const { id: closed } = (await db.queryOne<{ id: string }>("UPDATE financial_operations_alerts SET status = 'resolved' WHERE alert_type = 'payment_charged_twice' RETURNING id"))!;
    assert.ok(closed);
    await processPaymentAdjustmentEvent(db, { provider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: payment.providerReference, providerCaseReference: "case-1", adjustmentType: "chargeback", amount: payment.amount + 100_00, currency: "NGN", status: "lost", occurredAt: new Date().toISOString(), rawPayload: {} } });
    await createUser(db, { phoneNumber: "+2348077770306", roles: ["ops_admin"], name: "Refund Operator" });
    const cookie = adminSessionCookie(await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, "+2348077770306")).token), testEnv.AUTH_SESSION_SECRET!);
    const server = createAppServer({ db, env: testEnv, paymentProvider: mockPaymentProvider });
    try {
      const baseUrl = await listen(server);
      const page = await (await fetch(`${baseUrl}/admin/payment-adjustments`, { headers: { cookie } })).text();
      const money = `NGN ${(payment.amount / 100).toFixed(2)}`.replace(".", "\\.");
      assert.match(page, new RegExp(`<strong>It is about the order&#39;s own charge, and the bank took money that Neo has not counted yet\\.</strong> Neo counts a loss of ${money}, which is all that is left\\. The seller gets nothing of it \\(their share is NGN [\\d.]+\\)\\. No button can undo this\\.</p><button[^>]*value="count">The bank took it: count what is left</button>`));
      assert.match(page, /<strong>The bank took nothing, the chargeback was won, or Neo already counted it\.<\/strong> Neo counts nothing, and this chargeback ends\. [^<]*<\/p><button[^>]*value="close">The provider took nothing more<\/button>/);
      assert.match(page, /<strong>It is about the second charge\.<\/strong> Neo counts nothing against the order, [^<]* Never choose this for another reason: Neo could then pay out money that is gone\.<\/p><button[^>]*value="leave">Leave the order as it is<\/button>/);
      assert.doesNotMatch(page, /Count it against the order<\/button>/);
      const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(page)![1]!;
      const answer = await fetch(`${baseUrl}/admin/payment-adjustments`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ action: "decide", decision: "count", note: "Checked.", csrfToken: extractCsrfToken(page), alertId: field("alertId"), left: field("left") }), redirect: "manual" });
      assert.equal(answer.status, 303);
      assert.equal((await getOrder(db, order.id)).status, "refunded");
    } finally {
      await close(server);
    }
  });
});

test("ops admins say on the page if the bank took what is left or nothing", async () => {
  for (const decision of ["count", "close"] as const) await withWebDbAsync(async (db) => {
    const { payment, order } = (await createPaidCheckoutFixture(db)).checkout;
    const report = (status: "opened" | "lost", amount: number, reference = "case-1") => processPaymentAdjustmentEvent(db, { provider: "mock", event: { kind: "adjustment", eventId: randomUUID(), providerReference: payment.providerReference, providerCaseReference: reference, adjustmentType: "chargeback", amount, currency: "NGN", status, occurredAt: new Date().toISOString(), rawPayload: {} } });
    await report("opened", payment.amount);
    await report("lost", payment.amount + 100_00);
    await createUser(db, { phoneNumber: "+2348077770305", roles: ["ops_admin"], name: "Refund Operator" });
    const cookie = adminSessionCookie(await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, "+2348077770305")).token), testEnv.AUTH_SESSION_SECRET!);
    const server = createAppServer({ db, env: testEnv, paymentProvider: mockPaymentProvider });
    try {
      const baseUrl = await listen(server);
      const read = async () => await (await fetch(`${baseUrl}/admin/payment-adjustments`, { headers: { cookie } })).text();
      const field = (body: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(body)![1]!;
      const money = (amount: number) => `NGN ${(amount / 100).toFixed(2)}`.replace(".", "\\.");
      const old = await read();
      assert.match(old, new RegExp(`The provider reported a loss of ${money(payment.amount + 100_00)}\\. Only ${money(payment.amount)} of the payment is left\\.`));
      assert.match(old, new RegExp(`<strong>The bank took money that Neo has not counted yet\\.</strong> Neo counts a loss of ${money(payment.amount)}, which is all that is left\\. The seller gets nothing of it \\(their share is NGN [\\d.]+\\)\\. No button can undo this\\.</p><button[^>]*value="count">The bank took it: count what is left</button>`));
      assert.match(old, /Neo counts nothing, and this chargeback ends\. Neo&#39;s normal checks decide if the seller can get what is left for them \(NGN [\d.]+\)\.<\/p><button[^>]*value="close">The provider took nothing more<\/button>/);
      assert.doesNotMatch(old, /value="leave"/);
      const send = (page: string) => fetch(`${baseUrl}/admin/payment-adjustments`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ action: "decide", decision, note: "Checked.", csrfToken: extractCsrfToken(page), alertId: field(page, "alertId"), left: field(page, "left") }), redirect: "manual" });
      await report("lost", 1_000_00, "meanwhile");
      const refused = await send(old), fresh = await refused.text();
      assert.equal(refused.status, 400);
      assert.match(fresh, new RegExp(`The amounts on your page are old\\. ${money(payment.amount - 1_000_00)} of this payment is left now\\.`));
      assert.match(fresh, new RegExp(`Neo counts a loss of ${money(payment.amount - 1_000_00)}`));
      assert.equal((await send(fresh)).status, 303);
      assert.doesNotMatch(await read(), /name="decision"/);
      assert.equal((await getOrder(db, order.id)).status, decision === "count" ? "refunded" : "paid");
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
      assert.match(queueBody, /Payments and receipts/);
      assert.match(queueBody, new RegExp(checkout.payment.neoReference));
      assert.match(queueBody, /Mark confirmed/);
      const csrfToken = extractCsrfToken(queueBody);

      const decisionResponse = await reviewedFetch(`${baseUrl}/admin/reconciliation`, {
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
      assert.equal(decisionResponse.headers.get("location"), "/admin/reconciliation?done=payment");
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

      const decisionResponse = await reviewedFetch(`${baseUrl}/admin/reconciliation`, {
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
      assert.equal(decisionResponse.headers.get("location"), "/admin/reconciliation?done=payment");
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
      assert.match(queueBody, /Order disputes/);
      assert.match(queueBody, /Evidence 1/);
      assert.match(queueBody, /Ask seller/);
      const csrfToken = extractCsrfToken(queueBody);

      const decisionResponse = await reviewedFetch(`${baseUrl}/admin/disputes`, {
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
      assert.equal(decisionResponse.headers.get("location"), "/admin/disputes?done=dispute");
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

      const completed = await reviewedFetch(`${baseUrl}/admin/privacy`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: new URLSearchParams({ csrfToken, requestId: opened.id, status: "completed", notes: "Identity verified; eligible profile data deleted; payment audit retained." }),
        redirect: "manual",
      });
      const stored = await privacyDeletionRequestForPhone(db, buyer.phoneNumber);
      const audits = await auditLogsForEntity(db, "privacy_request", opened.id);

      assert.equal(completed.status, 303);
      assert.equal(completed.headers.get("location"), "/admin/privacy?done=privacy");
      assert.equal(stored?.status, "fulfilment_blocked");
      assert.equal(stored?.resolvedAt, undefined);
      assert.equal(stored?.fulfilmentAssessment?.outcome, "blocked");
      assert.match(stored?.resolutionNotes ?? "", /full deletion and anonymisation postconditions are not yet proved/i);
      assert.deepEqual(audits.map((audit) => audit.action), ["privacy_request.opened", "privacy_request.fulfilment_blocked"]);

      const blockedQueue = await fetch(`${baseUrl}/admin/privacy`, { headers: { cookie } });
      const blockedBody = await blockedQueue.text();
      assert.match(blockedBody, /Fulfilment blocked/i);
      assert.match(blockedBody, /Identity profile: Blocked \(Execution disabled\)/i);
      assert.match(blockedBody, /Check and complete deletion/);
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
      assert.match(body, /Sign in to Neo admin/);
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
    assert.match(String(unauthenticated?.body), /Sign in to Neo admin/);

    const supportSession = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, supportAdmin.phoneNumber)).token);
    const supportCookie = adminSessionCookie(supportSession, testEnv.AUTH_SESSION_SECRET!);
    const forbidden = await webResponseForRequest(db, testEnv, "GET", "/admin/conversation-traces?sessionId=trace-session-1", undefined, { cookie: supportCookie });
    assert.equal(forbidden?.status, 403);

    const opsSession = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, opsAdmin.phoneNumber)).token);
    const opsCookie = adminSessionCookie(opsSession, testEnv.AUTH_SESSION_SECRET!);
    const response = await webResponseForRequest(db, testEnv, "GET", "/admin/conversation-traces?sessionId=trace-session-1", undefined, { cookie: opsCookie });
    const body = String(response?.body ?? "");
    assert.equal(response?.status, 200);
    assert.match(body, /<h1>Conversation history<\/h1>/);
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
    assert.match(String(quality?.body), /Problems detected in the last/);
    assert.match(String(quality?.body), /Handoff Sla Overdue/);
  });
});

test("support admins can identify and release mandatory conversation holds through the protected queue", async () => {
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
    assert.match(queueBody, /<h1>Support<\/h1>/);
    assert.match(queueBody, new RegExp(opened.supportCase.reference));
    assert.match(queueBody, /I need a human/);
    assert.match(queueBody, /paused for this whole conversation/);
    assert.match(queueBody, /Claim case/);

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
    assert.equal(assigned?.headers?.Location, "/admin/support?done=support-assign");
    assert.equal((await getSupportCase(db, opened.supportCase.id)).assignedAdminUserId, admin.id);
    const assignedQueue = await webResponseForRequest(db, testEnv, "GET", "/admin/support", undefined, { cookie });
    assert.match(String(assignedQueue?.body ?? ""), /Close case and resume automation/);

    const resume = new URLSearchParams({ csrfToken, intent: "resume", supportCaseId: opened.supportCase.id, notes: "Reviewed the order question and confirmed automation can continue." });
    const reviewPage = await webResponseForRequest(db, testEnv, "POST", "/admin/support", resume.toString(), { cookie });
    resume.set("confirmation", /name="confirmation" value="([^"]+)"/.exec(String(reviewPage?.body))![1]!);
    const resumed = await webResponseForRequest(db, testEnv, "POST", "/admin/support", resume.toString(), { cookie });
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
      assert.match(body, /Sign in to Neo admin/);
    } finally {
      await close(server);
    }
  });
});

test("admin claim does not reveal whether a phone has an admin role", async () => {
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

      assert.equal(response.status, 202);
      assert.match(body, /If that number belongs to a staff account/);
      assert.doesNotMatch(body, /No admin user is linked/);
      assert.equal(body.includes(fixture.sellerPhone), false);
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

test("seller dashboard claim does not reveal whether a phone has a merchant", async () => {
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

      assert.equal(response.status, 202);
      assert.match(body, /If that phone is linked to a seller workspace/);
      assert.doesNotMatch(body, /No seller merchant is linked|2348000000000/);
    } finally {
      await close(server);
    }
  });
});

test("creator claim does not reveal whether a phone has a creator profile", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({ db, env: testEnv });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/creator/claim`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ phoneNumber: "+2348000000000" }),
      });
      const body = await response.text();

      assert.equal(response.status, 202);
      assert.match(body, /If that phone is linked to a creator profile/);
      assert.doesNotMatch(body, /No creator profile is linked|2348000000000/);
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

test("disabled WhatsApp Commerce rejects checkout and skips seller verification before and after queueing", async () => {
  await withWebDbAsync(async (db) => {
    const server = createAppServer({
      db,
      env: { ...testEnv, COMMERCE_WHATSAPP_ENABLED: false, META_APP_SECRET: "test-flow", META_WHATSAPP_FLOW_PRIVATE_KEY: "configured" },
    });
    try {
      const baseUrl = await listen(server);
      const checkout = await fetch(`${baseUrl}/webhooks/whatsapp/flows`, { method: "POST", body: "{}" });
      assert.equal(checkout.status, 404);
      const rawBody = JSON.stringify({
        eventId: "disabled-seller-flow", providerMessageId: "disabled-seller-flow",
        fromPhoneNumber: "+2348000000099", messageType: "flow", body: "flow completed",
        flowResponse: { flow_type: "seller_identity", flow_token: "expired" },
        identityVerificationRequestId: "previously-queued",
      });
      const receipt = await fetch(`${baseUrl}/webhooks/whatsapp`, {
        method: "POST", body: rawBody,
        headers: { "content-type": "application/json", "x-neo-whatsapp-signature": createMockWhatsAppSignature(rawBody) },
      });
      assert.equal(receipt.status, 200);
      const { inboxEventId } = await receipt.json() as { inboxEventId: string };
      await waitUntil(async () => (await db.queryOne<{ status: string }>("SELECT status FROM inbox_events WHERE id = $1", [inboxEventId]))?.status === "completed", 5000);
      assert.equal(await db.queryOne("SELECT id FROM merchant_identity_verification_requests"), undefined);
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

function sellerProductPhotoForm(
  csrfToken: string,
  intent: "create_draft" | "save",
  input: { title: string; sku: string; productId?: string; variantId?: string; photo?: Buffer; removePhoto?: boolean },
): FormData {
  const form = new FormData();
  form.set("csrfToken", csrfToken);
  form.set("intent", intent);
  form.set("title", input.title);
  form.set("category", "fashion");
  form.set("description", "A clear product-photo test listing.");
  form.set("priceNaira", "25000");
  form.set("stock", "3");
  form.set("variantName", "Default");
  form.set("sku", input.sku);
  if (input.productId) form.set("productId", input.productId);
  if (input.variantId) form.set("variantId", input.variantId);
  if (input.photo) form.set("productImage", new Blob([Uint8Array.from(input.photo)], { type: "image/png" }), "product.png");
  if (input.removePhoto) form.set("removePhoto", "yes");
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

test("buyer order, admin, seller and creator verify paths set Secure for staging and production", async () => {
  await withWebDbAsync(async (db) => {
    const { fixture, checkout } = await createPaidCheckoutFixture(db);
    const admin = await createUser(db, { phoneNumber: "+2348000000141", roles: ["ops_admin"], name: "Cookie Admin" });
    const creator = await createUser(db, { phoneNumber: "+2348000000142", name: "Cookie Creator" });
    await createCreatorProfile(db, { actor: { actorType: "user", actorId: creator.id }, displayName: "Cookie Creator", handle: "cookie-creator", userId: creator.id });
    for (const APP_ENV of ["staging", "production", "test"] as const) {
      const env = { ...testEnv, APP_ENV };
      const cases = [
        [`/orders/${checkout.order.orderNumber}/verify`, await createBuyerOrderAuthChallenge(db, checkout.order.orderNumber, "+2348090001111")],
        ["/admin/verify", await createAdminAuthChallenge(db, admin.phoneNumber)],
        ["/seller/verify", await createSellerAuthChallenge(db, fixture.sellerPhone)],
        ["/creator/verify", await createCreatorAuthChallenge(db, creator.phoneNumber)],
      ] as const;
      for (const [path, challenge] of cases) {
        const result = await webResponseForRequest(db, env, "GET", `${path}?token=${challenge.token}`, undefined, {
          uploadStorage: { get: assert.fail, put: assert.fail, remove: assert.fail },
        });
        assert.equal(result?.status, 303, path);
        const cookie = result?.headers?.["Set-Cookie"] ?? "";
        assert.match(cookie, /; HttpOnly/i, path);
        assert.equal(/; Secure(?:;|$)/i.test(cookie), APP_ENV !== "test", `${APP_ENV} ${path}`);
      }
    }
  });
});

/** Posts a consequential admin action, then confirms the review page it answers with. */
async function reviewedFetch(url: string, init: RequestInit & { body: URLSearchParams }): Promise<Response> {
  const first = await fetch(url, init);
  if (first.status !== 200) return first;
  const confirmation = /name="confirmation" value="([^"]+)"/.exec(await first.text())?.[1];
  assert.ok(confirmation, "the action is reviewed first");
  return await fetch(url, { ...init, body: new URLSearchParams([...init.body, ["confirmation", confirmation]]) });
}
