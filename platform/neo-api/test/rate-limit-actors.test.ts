import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { createAppServer } from "../src/entry/dev-server";
import { createHomesMobileAuthChallenge, verifyHomesMobileChallengeAndCreateSession } from "../src/homes/homes-mobile-auth";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { claimNextInboxEvent, failInboxEvent, getInboxEvent, TransientProviderError } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { createObservability, type StructuredLogEvent } from "../src/shared/observability";
import { CHANNEL_ROUTE_SCHEMA_VERSION, createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { sweepExpiredRateLimits } from "../src/shared/rate-limit";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { allowWhatsAppPaidWork } from "../src/shared/whatsapp-rate-limit";

const fixedTime = new Date("2026-12-22T09:00:00.000Z");
const secret = "synthetic-actor-rate-limit-secret";
const env: RuntimeEnv = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1", PROCESS_ROLE: "web", AUTH_SESSION_SECRET: secret,
  RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_AI_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
  TRUSTED_PROXY_CIDRS: "127.0.0.1/32,10.24.0.0/24",
};

async function serverFor(db: AppDatabase, settings: Partial<RuntimeEnv> = {}) {
  const logs: StructuredLogEvent[] = [];
  const server = createAppServer({ db, env: { ...env, ...settings }, rateLimitNow: () => fixedTime,
    observability: createObservability({ write: (line) => logs.push(JSON.parse(line)) }) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    logs,
    async send(path: string, options?: RequestInit) {
      const response = await fetch(origin + path, { ...options, redirect: "manual" });
      return { status: response.status, retryAfter: response.headers.get("retry-after"), body: await response.text() };
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("creator and order claim and verify share a limit across URL variants", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const app = await serverFor(db);
  try {
    const operations = [
      { path: () => "/cre%61tor/claim", blocked: "/creator/claim", method: "POST" },
      { path: () => "/creator/%76erify?token=synthetic-invalid", blocked: "/creator/verify", method: "GET" },
      { path: (attempt: number) => `/orders/SYNTHETIC-${attempt}`, blocked: "/orders/SYNTHETIC-22", method: "POST" },
      { path: (attempt: number) => `/orders/SYNTHETIC-${attempt}/verify?token=synthetic-invalid`, blocked: "/orders/SYNTHETIC-22/verify", method: "GET" },
    ];
    for (const { path, blocked, method } of operations) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const before = await app.send(path(attempt), { method, headers: { "x-forwarded-for": `198.51.100.${attempt + 1}, 192.0.2.100, 10.24.0.4` } });
        assert.notEqual(before.status, 429);
      }
      const limited = await app.send(blocked, { method, headers: { "x-forwarded-for": "192.0.2.100, 10.24.0.4" } });
      assert.equal(limited.status, 429, blocked);
      assert.equal(limited.retryAfter, "60", blocked);
      assert.notEqual((await app.send(blocked, { method, headers: { "x-forwarded-for": "192.0.2.101, 10.24.0.4" } })).status, 429);
    }
    const keys = await db.query<{ bucket_key: string }>("SELECT bucket_key FROM rate_limit_buckets");
    assert.equal(keys.length, 8);
    assert.doesNotMatch(JSON.stringify({ keys, logs: app.logs }), /192\.0\.2\.|198\.51\.100\.|SYNTHETIC-22/);
  } finally {
    await app.close();
    await db.close();
  }
});

test("deployed proxy fallback keeps claim capacity and preserves legacy Neo Core hops", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const app = await serverFor(db, { APP_ENV: "production", TRUSTED_PROXY_CIDRS: undefined });
  const legacy = await serverFor(db, { APP_ENV: "production", TRUSTED_PROXY_CIDRS: undefined, TRUSTED_PROXY_HOPS: 2 });
  try {
    assert.ok(app.logs.some(({ event, message }) => event === "rate_limit.proxy_config" && /TRUSTED_PROXY_CIDRS/.test(String(message))));
    for (let attempt = 1; attempt <= 21; attempt++) {
      for (const path of ["/creator/claim", `/orders/SYNTHETIC-${attempt}`]) {
        const response = await app.send(path, { method: "POST", headers: { "x-forwarded-for": `192.0.2.${attempt}` } });
        assert.notEqual(response.status, 429);
      }
    }
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM rate_limit_buckets"))?.count, 2);
    for (const address of ["192.0.2.71", "192.0.2.72"]) {
      await legacy.send("/workspace", { headers: { "x-forwarded-for": `${address}, 10.24.0.5` } });
    }
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM rate_limit_buckets WHERE bucket_key LIKE 'neo-application-review:%'"))?.count, 2);
  } finally {
    await legacy.close();
    await app.close();
    await db.close();
  }
});

async function sellerCookie(db: AppDatabase, phoneNumber: string, businessName: string) {
  const user = await createUser(db, { phoneNumber, name: businessName, roles: ["merchant_owner"] });
  const address = await createAddress(db, { userId: user.id, phoneNumber, recipientName: businessName,
    line1: "Synthetic market road", city: "Lagos", state: "Lagos", country: "Nigeria" });
  await createMerchant(db, { ownerUserId: user.id, businessName, category: "apparel", whatsappNumber: phoneNumber,
    pickupAddressId: address.id, verificationStatus: "verified", kycLevel: "basic", status: "active" });
  return sellerSessionCookie(await verifySellerAuthChallenge(db, (await createSellerAuthChallenge(db, phoneNumber)).token), secret).split(";")[0]!;
}

test("Homes and seller limits use verified actors and send Retry-After", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const app = await serverFor(db);
  try {
    const mobileSession = async (phoneNumber: string) => {
      const challenge = await createHomesMobileAuthChallenge(db, { phoneNumber });
      return await verifyHomesMobileChallengeAndCreateSession(db, { challengeId: challenge.challengeId, code: challenge.code, platform: "native" });
    };
    const first = await mobileSession("+2348000000071");
    const second = await mobileSession("+2348000000072");
    const mobileHeaders = (token: string) => ({ authorization: `Bearer ${token}`, "x-participant-id": second.session.participantId,
      "x-forwarded-for": "192.0.2.180", "content-type": "application/json" });
    const read = (token: string) => app.send("/api/homes/me", { headers: mobileHeaders(token) });
    const write = (token: string) => app.send("/api/homes/me/profile", { method: "PATCH", headers: mobileHeaders(token), body: "{}" });
    assert.equal((await read(first.token)).status, 200);
    assert.equal((await read("synthetic-unverified")).status, 401);
    const cap = async (rule: string, count: number) => assert.equal((await db.execute(
      "UPDATE rate_limit_buckets SET request_count=$1 WHERE bucket_key LIKE $2 AND request_count=1", [count, rule + ":%"],
    )).changes, 1);
    await cap("homes-api-read", 120);
    const blockedRead = await read(first.token);
    assert.equal(blockedRead.status, 429);
    assert.equal(blockedRead.retryAfter, "60");
    assert.equal((await read(second.token)).status, 200);

    assert.notEqual((await write(first.token)).status, 429);
    await cap("homes-api-write", 60);
    assert.equal((await write(first.token)).retryAfter, "60");
    assert.notEqual((await write(second.token)).status, 429);

    const owner = await sellerCookie(db, "+2348000000073", "Synthetic Riverside Shop");
    const other = await sellerCookie(db, "+2348000000074", "Synthetic Summit Shop");
    const form = (cookie: string, path = "/seller/handoff") => app.send(path, {
      method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "192.0.2.180" },
      body: "fixture=without-csrf",
    });
    assert.equal((await form(owner)).status, 403);
    await cap("seller-web", 60);
    assert.equal((await form(owner, "/%73eller/catalogue")).retryAfter, "60");
    assert.equal((await form(other)).status, 403);
    assert.equal((await form("synthetic_fake_seller=ab")).status, 403);

    const auth = await app.send("/api/homes/auth/challenge", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ phone: "+2348000000071" }),
    });
    assert.equal(auth.status, 429);
    assert.ok(Number(auth.retryAfter) > 1 && Number(auth.retryAfter) <= 60);
    await db.execute("ALTER TABLE rate_limit_buckets RENAME TO synthetic_unavailable_rate_limits");
    assert.equal((await read(second.token)).status, 503);
    assert.equal((await form(other)).status, 503);
  } finally {
    await app.close();
    await db.close();
  }
});

test("paid-work guard isolates verified participants and queues one notice across concurrent denials", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const route = {
    schemaVersion: CHANNEL_ROUTE_SCHEMA_VERSION, routeId: "synthetic-rate-limit-route", enabled: true, channel: "whatsapp",
    provider: "mock", accountId: "synthetic-account", addressId: "synthetic-address", tenantId: "neo", domain: "commerce", environment: "test",
    eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1",
    operationalProfile: { displayAddress: "+2348000000079", credentialProfileId: "synthetic-credentials", credentialVersion: "mock-1",
      featureProfileId: "synthetic-feature", templateProfileId: "synthetic-template", flowProfileId: "synthetic-flow", evidenceProfileId: "synthetic-evidence" },
  } as const;
  const routes = createChannelRouteDirectory(route, {
    ...route, routeId: "synthetic-speech-route", addressId: "synthetic-speech-address",
    operationalProfile: { ...route.operationalProfile, displayAddress: "+2348000000078" },
  });
  const phone = "+2348000000075";
  const other = "+2348000000076";
  try {
    async function receipt(fromPhoneNumber: string, messageType: "text" | "audio", routed = true) {
      const eventId = `synthetic-message-${fromPhoneNumber === phone ? "first" : "second"}-${messageType}-${routed}`;
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber, messageType,
        body: "Synthetic message", channelAddress: { businessAccountId: "synthetic-account",
          phoneNumberId: messageType === "audio" ? "synthetic-speech-address" : "synthetic-address" } });
      const received = await receiveWhatsAppCallback(db, { rawBody, signature: createMockWhatsAppSignature(rawBody),
        provider: mockWhatsAppProvider, channelRoutes: routed ? routes : undefined, environment: "test", now: fixedTime.toISOString() });
      assert.equal(await allowWhatsAppPaidWork(db, { inboxEventId: received.event.id, kind: "ai", secret, now: fixedTime }), false);
      assert.equal((await claimNextInboxEvent(db, "synthetic-worker", { now: fixedTime.toISOString() }))?.id, received.event.id);
      return received.event.id;
    }
    const aText = await receipt(phone, "text");
    const bText = await receipt(other, "text");
    const unrouted = await receipt(other, "audio", false);
    const aAudio = await receipt(phone, "audio");
    const run = (inboxEventId: string, kind: "ai" | "speech" = "ai", now = fixedTime) =>
      allowWhatsAppPaidWork(db, { inboxEventId, kind, secret, now });
    assert.equal(await run(unrouted, "speech"), false);
    assert.equal(await run(aText, "speech"), false);

    const ai = await Promise.all(Array.from({ length: 15 }, () => run(aText)));
    assert.equal(ai.filter(Boolean).length, 10);
    assert.equal(await run(bText), true);
    const speech = await Promise.all(Array.from({ length: 8 }, () => run(aAudio, "speech")));
    assert.equal(speech.filter(Boolean).length, 5);
    const notices = await db.query<{ canonical_payload_json: string; idempotency_key: string }>("SELECT canonical_payload_json, idempotency_key FROM outbox_commands");
    assert.equal(notices.length, 1);
    assert.equal(JSON.parse(notices[0]!.canonical_payload_json).message.toPhoneNumber, phone);
    assert.match(JSON.parse(notices[0]!.canonical_payload_json).message.body, /reached the limit.*try again/);
    assert.doesNotMatch(notices[0]!.idempotency_key, /23480000000/);
    const keys = await db.query<{ bucket_key: string }>("SELECT bucket_key FROM rate_limit_buckets");
    assert.ok(keys.every(({ bucket_key }) => /^whatsapp-(?:ai|speech|paid-notice):[a-f0-9]{64}$/.test(bucket_key)));

    const nextWindow = new Date(fixedTime.getTime() + 60_000);
    assert.equal(await run(aText, "ai", nextWindow), true);
    await sweepExpiredRateLimits(db, nextWindow);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM rate_limit_buckets"))?.count, 1);
    await db.execute("ALTER TABLE rate_limit_buckets RENAME TO synthetic_unavailable_rate_limits");
    const failure = await run(bText, "ai", nextWindow).then(
      () => assert.fail("paid work must stop when the rate-limit table is unavailable"),
      (error: unknown) => error,
    );
    assert.ok(failure instanceof TransientProviderError);
    const retried = await failInboxEvent(db, await getInboxEvent(db, bText), failure, nextWindow.toISOString());
    assert.equal(retried.status, "retry");
  } finally {
    await db.close();
  }
});
