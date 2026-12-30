import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { createAppServer } from "../src/entry/dev-server";
import { createHomesMobileAuthChallenge, verifyHomesMobileChallengeAndCreateSession } from "../src/homes/homes-mobile-auth";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { claimNextInboxEvent, claimNextOutboxCommand, completeInboxEvent, failInboxEvent, getInboxEvent, TransientProviderError, type OutboxCommand } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { createObservability, type StructuredLogEvent } from "../src/shared/observability";
import { CHANNEL_ROUTE_SCHEMA_VERSION, createChannelRouteDirectory } from "../src/shared/platform/channel-routing";
import { createPrivacyDeletionRequest, privacyFulfilmentTasksForRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import { deliverWhatsAppOutboxCommand, receiveWhatsAppCallback, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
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
    const read = (token: string, path = "/api/homes/me") => app.send(path, { headers: mobileHeaders(token) });
    const homesPaths = [
      "/api/homes/listings", "/api/homes/listings/browse",
      "/api/homes/searches", "/api/homes/search-agent",
      "/api/homes/connections/session", "/api/homes/interests", "/api/homes/introductions",
      "/api/homes/notifications", "/api/homes/privacy", "/api/homes/staff-operations",
      "/api/homes/me", "/api/homes/auth/session", "/api/homes/maps-details/areas",
      "/api/homes/rental-costs/fee-types", "/api/homes/inspection-trust/requests", "/api/homes/workplace",
    ];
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
    for (const path of homesPaths) {
      const refused = await read(first.token, path);
      assert.equal(refused.status, 429, path);
      assert.equal(refused.retryAfter, "60", path);
    }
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
    assert.equal((await form(owner, "/%73eller/%63atalogue")).retryAfter, "60");
    assert.equal((await form(other)).status, 403);
    assert.ok(app.logs.some((row) => row.event === "http.request" && row.path === "/seller/catalogue" && row.status === 429));
    assert.equal((await form("synthetic_fake_seller=ab")).status, 403);

    const auth = await app.send("/api/homes/auth/challenge", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ phone: "+2348000000071" }),
    });
    assert.equal(auth.status, 429);
    assert.ok(Number(auth.retryAfter) > 1 && Number(auth.retryAfter) <= 60);
    const signOut = (token: string) => app.send("/api/homes/auth/sign-out", { method: "POST", headers: mobileHeaders(token) });
    assert.equal((await signOut(first.token)).status, 200, "sign-out remains available over the limit");
    const expired = await mobileSession("+2348000000085");
    await db.execute("UPDATE homes_mobile_sessions SET expires_at=$1 WHERE id=$2", [fixedTime.toISOString(), expired.session.sessionId]);
    await db.execute("ALTER TABLE rate_limit_buckets RENAME TO synthetic_unavailable_rate_limits");
    for (const path of homesPaths) {
      assert.equal((await read(second.token, path)).status, 503, path);
    }
    for (const path of ["/api/homes/me", "/api/homes/searches", "/api/homes/notifications", "/api/homes/staff-operations"]) {
      assert.equal((await app.send(path)).status, 401, path);
      assert.equal((await read(expired.token, path)).status, 401, path);
    }
    assert.equal((await signOut(second.token)).status, 200, "sign-out remains available when the counter is down");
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
  const other = "+2348060000076";
  try {
    let receiptSequence = 0;
    async function receipt(fromPhoneNumber: string, messageType: "text" | "audio", routed = true, now = fixedTime) {
      const eventId = `synthetic-message-${++receiptSequence}`;
      const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber, messageType,
        body: "Synthetic message", channelAddress: { businessAccountId: "synthetic-account",
          phoneNumberId: messageType === "audio" ? "synthetic-speech-address" : "synthetic-address" } });
      const received = await receiveWhatsAppCallback(db, { rawBody, signature: createMockWhatsAppSignature(rawBody),
        provider: mockWhatsAppProvider, channelRoutes: routed ? routes : undefined, environment: "test", now: now.toISOString() });
      assert.equal(await allowWhatsAppPaidWork(db, { inboxEventId: received.event.id, kind: "ai", secret, now: fixedTime }), "unavailable");
      assert.equal((await claimNextInboxEvent(db, "synthetic-worker", { now: now.toISOString() }))?.id, received.event.id);
      return received.event.id;
    }
    const run = (inboxEventId: string, kind: "ai" | "speech" = "ai", now = fixedTime) =>
      allowWhatsAppPaidWork(db, { inboxEventId, kind, secret, now });
    const complete = (id: string) => completeInboxEvent(db, id, undefined, fixedTime.toISOString());
    async function retry(id: string, when: Date, error = new TransientProviderError("Synthetic retry")) {
      const settled = await failInboxEvent(db, await getInboxEvent(db, id), error, when.toISOString());
      assert.equal(settled.status, "retry");
      const afterBackoff = new Date(Date.parse(settled.nextAttemptAt) + 1);
      assert.equal((await claimNextInboxEvent(db, "replacement-worker", { now: afterBackoff.toISOString() }))?.id, id);
      return afterBackoff;
    }
    const aText = await receipt(phone, "text");
    const unrouted = await receipt(other, "audio", false);
    assert.equal(await run(unrouted, "speech"), "unavailable");
    await complete(unrouted);
    assert.equal(await run(aText, "speech"), "unavailable");
    const originalPayload = (await db.queryOne<{ payload_json: string }>("SELECT payload_json FROM inbox_events WHERE id=$1", [aText]))!.payload_json;
    const payload = JSON.parse(originalPayload);
    for (const mismatch of [{ tenantId: "synthetic-other-tenant" }, { addressId: "synthetic-other-address" }]) {
      await db.execute("UPDATE inbox_events SET payload_json=$1 WHERE id=$2", [JSON.stringify({
        ...payload, channelRoute: { ...payload.channelRoute, ...mismatch },
      }), aText]);
      assert.equal(await run(aText), "unavailable");
    }
    await db.execute("UPDATE inbox_events SET payload_json=$1 WHERE id=$2", [originalPayload, aText]);
    assert.ok((await Promise.all(Array.from({ length: 15 }, () => run(aText)))).every((decision) => decision === "allowed"));
    // Leave the first worker's claim unfinished and reclaim it after lease expiry.
    const retryTime = new Date(fixedTime.getTime() + 30_001);
    assert.equal((await claimNextInboxEvent(db, "replacement-after-crash", { now: retryTime.toISOString() }))?.id, aText);
    assert.equal(await run(aText, "ai", retryTime), "allowed");
    assert.equal((await db.queryOne("SELECT request_count FROM rate_limit_buckets WHERE bucket_key LIKE 'whatsapp-ai:%'"))?.request_count, 1);
    await complete(aText);

    for (let index = 0; index < 9; index++) {
      const id = await receipt(phone, "text", true, retryTime);
      assert.equal(await run(id, "ai", retryTime), "allowed");
      await complete(id);
    }
    const denied = await receipt(phone, "text", true, retryTime);
    await db.execute(`CREATE FUNCTION reject_test_notice() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic outbox failure'; END; $$;
      CREATE TRIGGER reject_test_notice BEFORE INSERT ON outbox_commands
      FOR EACH ROW EXECUTE FUNCTION reject_test_notice();`);
    await assert.rejects(run(denied, "ai", retryTime), /synthetic outbox failure/);
    assert.equal((await db.queryOne("SELECT paid_ai_allowed FROM inbox_events WHERE id=$1", [denied]))?.paid_ai_allowed, null);
    assert.equal((await db.queryOne("SELECT request_count FROM rate_limit_buckets WHERE bucket_key LIKE 'whatsapp-ai:%'"))?.request_count, 10);
    const disconnected = new Proxy(db, {
      get(target, key) {
        if (key === "queryOne") return () => target.queryOne("SELECT pg_terminate_backend(pg_backend_pid())");
        const member = Reflect.get(target, key);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const lostConnection = await allowWhatsAppPaidWork(disconnected, { inboxEventId: denied, kind: "ai", secret, now: retryTime }).then(
      () => assert.fail("Expected the connection loss to request a retry"), (cause: unknown) => cause);
    assert.ok(lostConnection instanceof TransientProviderError);
    let failureTime = await retry(denied, retryTime, lostConnection);
    for (const [code, label] of [["40P01", "deadlock"], ["08006", "connection failure SQLSTATE"], ["40001", "serialization failure"]]) {
      await db.execute(`CREATE OR REPLACE FUNCTION reject_test_notice() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic database failure' USING ERRCODE = '${code}'; END; $$;`);
      const error = await run(denied, "ai", failureTime).then(
        () => assert.fail(`Expected a retry for ${label}`), (cause: unknown) => cause);
      assert.ok(error instanceof TransientProviderError, label);
      assert.equal((await db.queryOne("SELECT paid_ai_allowed FROM inbox_events WHERE id=$1", [denied]))?.paid_ai_allowed, null);
      assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM outbox_commands"))?.count, 0);
      failureTime = await retry(denied, failureTime, error);
    }
    await db.execute("DROP TRIGGER reject_test_notice ON outbox_commands");
    assert.ok((await Promise.all(Array.from({ length: 5 }, () => run(denied, "ai", failureTime)))).every((decision) => decision === "limited"));
    assert.equal((await db.queryOne("SELECT paid_ai_allowed FROM inbox_events WHERE id=$1", [denied]))?.paid_ai_allowed, false);

    for (let index = 0; index < 6; index++) {
      const id = await receipt(phone, "audio", true, retryTime);
      assert.equal(await run(id, "speech", failureTime), index < 5 ? "allowed" : "limited");
      assert.deepEqual(await db.queryOne("SELECT paid_ai_allowed, paid_speech_allowed FROM inbox_events WHERE id=$1", [id]),
        { paid_ai_allowed: null, paid_speech_allowed: index < 5 });
      assert.equal(await run(id, "speech", failureTime), index < 5 ? "allowed" : "limited");
      await complete(id);
    }
    const legacy = await createUser(db, { phoneNumber: other, name: "Synthetic legacy account", roles: ["buyer"] });
    await db.execute("UPDATE users SET phone_number = $1 WHERE id = $2", ["08060000076", legacy.id]);
    const bText = await receipt(other, "text", true, failureTime);
    assert.equal(await run(bText, "ai", failureTime), "allowed");
    assert.equal((await db.queryOne("SELECT phone_number FROM users WHERE id=$1", [legacy.id]))?.phone_number, "08060000076");
    await complete(bText);
    const nextWindow = new Date(failureTime.getTime() + 60_000);
    const retryAfterWindow = await retry(denied, nextWindow);
    assert.equal(await run(denied, "ai", retryAfterWindow), "limited");
    await complete(denied);

    const actor = await db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1", [phone]);
    assert.ok(actor);
    const notices = await db.query<{ id: string; aggregate_id: string; canonical_payload_json: string; idempotency_key: string; trace_id: string }>(
      "SELECT id, aggregate_id, canonical_payload_json, idempotency_key, trace_id FROM outbox_commands");
    assert.equal(notices.length, 1);
    const cooldown = JSON.parse(notices[0]!.canonical_payload_json) as WhatsAppSendCommandPayload;
    assert.equal(cooldown.sourceEventId, denied);
    assert.equal(cooldown.routeId, route.routeId);
    assert.deepEqual(cooldown.message, {
      toPhoneNumber: phone,
      channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId, routeId: route.routeId },
      messageType: "text",
      body: "I couldn't process this message because you've reached the limit. Please try again in about a minute.",
    });
    assert.equal(notices[0]!.aggregate_id, actor.id);
    assert.match(notices[0]!.trace_id, /^trace_[a-f0-9-]{36}$/);
    assert.notEqual(notices[0]!.trace_id, denied);
    assert.doesNotMatch(JSON.stringify([notices[0]!.idempotency_key, notices[0]!.trace_id, notices[0]!.aggregate_id]), /23480000000/);
    const sequences = () => db.query("SELECT aggregate_type, aggregate_id FROM outbox_aggregate_sequences");
    assert.deepEqual(await sequences(), [{ aggregate_type: "whatsapp-paid-notice", aggregate_id: actor.id }]);
    const keys = await db.query<{ bucket_key: string }>("SELECT bucket_key FROM rate_limit_buckets");
    assert.ok(keys.every(({ bucket_key }) => /^whatsapp-(?:ai|speech|paid-notice):[a-f0-9]{64}$/.test(bucket_key)));

    const noticeClaim = await claimNextOutboxCommand(db, "synthetic-send", { now: retryAfterWindow.toISOString() });
    assert.equal(noticeClaim?.id, notices[0]!.id);
    const typedNotice = noticeClaim! as OutboxCommand<WhatsAppSendCommandPayload>;
    let sends = 0;
    const provider = { ...mockWhatsAppProvider, sendMessage(message: WhatsAppSendCommandPayload["message"]) {
      assert.equal(message.toPhoneNumber, phone);
      assert.match(message.body ?? "", /reached the limit.*try again/);
      sends++;
      return { providerMessageId: "synthetic-cooldown-send" };
    } };
    await assert.rejects(deliverWhatsAppOutboxCommand(db, { ...typedNotice, leaseOwner: "synthetic-old-claim" }, provider),
      { name: "InboundMessageErasedError" });
    assert.equal(sends, 0);
    await deliverWhatsAppOutboxCommand(db, typedNotice, provider);
    assert.equal(sends, 1);
    const request = await createPrivacyDeletionRequest(db, { userId: actor.id, phoneNumber: phone });
    const admin = await createUser(db, { phoneNumber: "+2348000000089", name: "Synthetic privacy admin", roles: ["ops_admin"] });
    const unexpectedUpload = async () => assert.fail("This erasure fixture has no private uploads");
    // The erasure connection must hold the same transaction lock as the paid-work guard.
    await db.execute(`CREATE TABLE test_erasure_lock_checks (held BOOLEAN NOT NULL);
      CREATE FUNCTION record_test_erasure_lock() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.privacy_erased_at IS NOT NULL AND OLD.privacy_erased_at IS NULL THEN
          INSERT INTO test_erasure_lock_checks (held) SELECT EXISTS (
            SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND objsubid = 1
              AND objid::bigint = (hashtext('canonical-participant:+2348000000075')::bigint & 4294967295)
          );
        END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER record_test_erasure_lock BEFORE UPDATE ON inbox_events
      FOR EACH ROW EXECUTE FUNCTION record_test_erasure_lock();`);
    const erased = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id },
      requestId: request.request.id, status: "completed", notes: "Synthetic paid-work erasure", now: retryAfterWindow.toISOString(),
      uploadStorage: { get: unexpectedUpload, put: unexpectedUpload, remove: unexpectedUpload } });
    assert.equal(erased.status, "completed", JSON.stringify(await privacyFulfilmentTasksForRequest(db, request.request.id)));
    assert.equal((await db.queryOne("SELECT bool_and(held) AS held FROM test_erasure_lock_checks"))?.held,
      true, "canonical erasure lock missing");
    const erasedInbox = () => db.queryOne(`SELECT conversation_key, payload_json, privacy_erased_at, paid_ai_allowed, paid_speech_allowed
      FROM inbox_events WHERE id = $1`, [denied]);
    assert.deepEqual(await erasedInbox(), { conversation_key: `deleted:${request.request.id}:${(await getInboxEvent(db, denied)).receiptOrder}`,
      payload_json: "{}", privacy_erased_at: retryAfterWindow.toISOString(), paid_ai_allowed: null, paid_speech_allowed: null });
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM inbox_events WHERE privacy_erased_at=$1 AND (paid_ai_allowed IS NOT NULL OR paid_speech_allowed IS NOT NULL)",
      [retryAfterWindow.toISOString()]))?.count, 0);
    const erasedNotice = () => db.queryOne(`SELECT aggregate_id, idempotency_key, trace_id, canonical_payload_json, response_json, status
      FROM outbox_commands WHERE id = $1`, [notices[0]!.id]);
    const marker = `erased:${noticeClaim!.id}`;
    assert.deepEqual(await erasedNotice(), { aggregate_id: marker, idempotency_key: marker, trace_id: "[erased]",
      canonical_payload_json: "{}", response_json: null, status: "cancelled" });
    assert.deepEqual(await sequences(), []);
    await assert.rejects(deliverWhatsAppOutboxCommand(db, typedNotice, provider), { name: "InboundMessageErasedError" });
    assert.equal(sends, 1, "the erased cooldown must never reach the provider again");

    await db.execute(`INSERT INTO rate_limit_buckets (bucket_key, window_started_at, reset_at, request_count, updated_at)
      SELECT 'synthetic-expired:' || i, $1, $1, 1, $1 FROM generate_series(1, 1002) i`, [fixedTime.toISOString()]);
    await sweepExpiredRateLimits(db, retryAfterWindow);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM rate_limit_buckets"))?.count, 0);
    const dead = await receipt(other, "audio", true, retryAfterWindow);
    assert.equal(await run(dead, "speech", retryAfterWindow), "allowed");
    assert.equal((await failInboxEvent(db, await getInboxEvent(db, dead), new Error("Synthetic terminal failure"), retryAfterWindow.toISOString())).status, "dead_letter");
    const atExpiry = new Date(fixedTime.getTime() + 24 * 60 * 60_000);
    const storedAI = async (id: string) => (await db.queryOne("SELECT paid_ai_allowed FROM inbox_events WHERE id=$1", [id]))?.paid_ai_allowed;
    await sweepExpiredRateLimits(db, new Date(atExpiry.getTime() - 1));
    assert.equal(await storedAI(bText), true);
    await sweepExpiredRateLimits(db, atExpiry);
    assert.equal(await storedAI(bText), null);
    assert.equal((await db.queryOne("SELECT paid_speech_allowed FROM inbox_events WHERE id=$1", [dead]))?.paid_speech_allowed, true);
    assert.equal((await erasedInbox())?.paid_ai_allowed, null);
    assert.equal((await erasedNotice())?.aggregate_id, marker);
    assert.deepEqual(await sequences(), []);
    assert.equal((await db.queryOne("SELECT COUNT(*)::int AS count FROM rate_limit_buckets"))?.count, 0);

    const newEvent = await receipt(other, "text", true, atExpiry);
    await db.execute("ALTER TABLE rate_limit_buckets RENAME TO synthetic_unavailable_rate_limits");
    const failure = await run(newEvent, "ai", atExpiry).then(
      () => assert.fail("paid work must stop when the rate-limit table is unavailable"),
      (error: unknown) => error,
    );
    assert.ok(failure instanceof TransientProviderError);
    const retried = await failInboxEvent(db, await getInboxEvent(db, newEvent), failure, atExpiry.toISOString());
    assert.equal(retried.status, "retry");
  } finally {
    await db.close();
  }
});
