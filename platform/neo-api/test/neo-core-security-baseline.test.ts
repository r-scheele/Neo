import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { createAddress, createMerchant, createUser } from "../src/commerce/commerce";
import { createSellerAuthChallenge, sellerSessionCookie, verifySellerAuthChallenge } from "../src/commerce/seller-auth";
import { createHomesMobileSession, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createObservability, type StructuredLogEvent } from "../src/shared/observability";
import { publicProgrammePaymentServer, signedProgrammeCapture } from "./neo-core-public-payment-fixture";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";

const sessionSecret = "synthetic-baseline-session-fixture";

test("Neo Core routes use shared per-surface buckets and log only bounded request metadata", async () => {
  const db = openTestDatabase();
  const events: StructuredLogEvent[] = [];
  const server = publicProgrammePaymentServer(db, {}, createObservability({ write: (line) => events.push(JSON.parse(line)) }));
  try {
    await runMigrations(db);
    const origin = await listen(server);
    const marker = "synthetic-private-marker-167";
    const request = (path: string, method = "GET") => fetch(origin + path, {
      method, redirect: "manual", headers: { "x-request-id": marker, cookie: `test=${marker}` },
    });
    const routes = [
      { path: (id: string) => `/register/${id}/instance/draft/submission/upload`, method: "POST", rule: "neo-document-upload", max: 45, operation: "document_upload" },
      { path: (id: string) => `/workspace/documents/${id}/version`, method: "GET", rule: "neo-document-download", max: 30, operation: "document_download" },
      { path: (id: string) => `/seller/programmes/${id}/instance/review`, method: "GET", rule: "neo-application-review", max: 120, operation: "application_review" },
      { path: (id: string) => `/workspace/reviews/${id}/instance/task/confirm`, method: "POST", rule: "neo-application-review", max: 120, operation: "application_review" },
      { path: (id: string) => `/register/${id}/instance/draft/submission?status=${marker}`, method: "GET", rule: "registration", max: 60, operation: "submission_status" },
    ];
    for (const { path, method, rule, max, operation } of routes) {
      const first = await request(path(marker), method);
      assert.ok(first.status >= 400 && first.status < 429);
      assert.match(first.headers.get("x-request-id")!, /^req_[0-9a-f-]{36}$/);
      await first.arrayBuffer();
      assert.equal((await db.execute(
        "UPDATE rate_limit_buckets SET request_count = $1, reset_at = $2 WHERE split_part(bucket_key, ':', 1) = $3 AND split_part(bucket_key, ':', 3) = $4",
        [max, new Date(Date.now() + 60_000).toISOString(), rule, method],
      )).changes, 1);
      const blocked = await request(path("another-workspace"), method);
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get("retry-after")) > 0);
      assert.equal(blocked.headers.get("cache-control"), "private, no-store");
      await blocked.arrayBuffer();
      assert.deepEqual(events.slice(-2).map(({ operation: value, status }) => [value, status]), [
        [operation, first.status], [operation, 429],
      ]);
      assert.equal(events.at(-1)?.rule, rule);
    }
    const buckets = await db.query<{ bucket_key: string }>("SELECT bucket_key FROM rate_limit_buckets");
    assert.equal(buckets.length, routes.length);
    for (const { bucket_key } of buckets) assert.match(bucket_key, /^[a-z-]+:[a-f0-9]{64}:(?:GET|POST):\/neo-core$/);
    // Template onboarding creates definitions: it shares the review bucket but reports its own operation.
    const template = await request(`/seller/programmes/${marker}/templates/preview`, "POST");
    assert.equal(template.status, 429);
    await template.arrayBuffer();
    assert.deepEqual([events.at(-1)?.operation, events.at(-1)?.status], ["application_definition", 429]);
    // Profile memory and booking routes are session-protected staff routes on the same per-surface bucket.
    for (const [path, method, operation] of [
      [`/workspace/profile-memory/${marker}`, "GET", "profile_memory"],
      [`/seller/bookings/${marker}/schedule/booking/payment`, "POST", "booking"],
    ] as const) {
      const limited = await request(path, method);
      assert.equal(limited.status, 429);
      await limited.arrayBuffer();
      assert.deepEqual([events.at(-1)?.operation, events.at(-1)?.status], [operation, 429]);
    }

    await db.execute("ALTER TABLE neo_programme_payment_intents RENAME TO neo_private_fixture_intents");
    const capture = signedProgrammeCapture({
      id: marker, provider_reference: marker, amount_minor_units: 100, currency: "NGN",
    });
    const callback = await fetch(`${origin}/webhooks/neo-core/paystack`, {
      method: "POST", body: capture.body, headers: { "x-paystack-signature": capture.signature },
    });
    assert.equal(callback.status, 503);
    await callback.arrayBuffer();
    assert.equal(events.at(-1)?.operation, "payment_callback");
    assert.equal(events.at(-1)?.errorClass, "DatabaseError");
    assert.equal(events.at(-1)?.errorCode, "42P01");

    await db.execute(`
      CREATE FUNCTION reject_baseline_rate_limit() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'synthetic-private-database-marker-167';
      END;
      $$;
      CREATE TRIGGER reject_baseline_rate_limit BEFORE INSERT ON rate_limit_buckets
      FOR EACH ROW EXECUTE FUNCTION reject_baseline_rate_limit();
    `);
    const failed = await request(routes[0]!.path(marker), "POST");
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { ok: false, error: "Request limit could not be checked. Please retry." });
    assert.equal(events.length, routes.length * 2 + 5);
    for (const event of events) {
      assert.equal(event.event, "neo_core.operation");
      assert.equal(event.level, Number(event.status) >= 500 ? "error" : event.status === 429 ? "warn" : "info");
      assert.ok(typeof event.durationMs === "number" && event.durationMs >= 0);
      assert.equal(event.traceId, event.requestId);
      assert.equal("path" in event || "remoteAddress" in event || "error" in event, false);
    }
    assert.equal(events.at(-1)?.outcome, "failed");
    assert.equal(events.at(-1)?.errorClass, "DatabaseError");
    assert.equal(events.at(-1)?.errorCode, "P0001");
    assert.doesNotMatch(JSON.stringify(events), /synthetic-private|another-workspace|neo_programme_payment_intents/);

    const workspaceTemplate = await request(`/workspace/programmes/${marker}/templates/preview`, "POST");
    await workspaceTemplate.arrayBuffer();
    assert.equal(events.at(-1)?.operation, "application_review");
  } finally {
    await close(server);
    await db.close();
  }
});

test("anonymous traffic and a signed-in organiser each have separate limits from other organisers", async () => {
  const db = openTestDatabase();
  const server = publicProgrammePaymentServer(db, { AUTH_SESSION_SECRET: sessionSecret, TRUSTED_PROXY_CIDRS: "10.24.0.0/24" });
  try {
    await runMigrations(db);
    const first = await organiser(db, "Riverside Academy", "+2348014700201");
    const second = await organiser(db, "Summit Academy", "+2348014700202");
    const origin = await listen(server);

    for (let index = 1; index <= 120; index += 1) {
      assert.equal(await status(origin, "/workspace", { "x-forwarded-for": `198.51.100.${index}` }), 401);
    }
    const forged = first.cookie.replace(/\.[^.]+$/, ".invalid");
    assert.equal(await status(origin, first.path, { cookie: forged, "x-forwarded-for": "203.0.113.99" }), 429);
    const firstHeaders = { cookie: first.cookie, "x-forwarded-for": "203.0.113.99" };
    assert.equal(await status(origin, first.path, firstHeaders), 200);

    // Only the two buckets above exist, and the anonymous one already has 121 requests.
    assert.equal((await db.execute(
      "UPDATE rate_limit_buckets SET request_count = 120, reset_at = $1 WHERE request_count = 1",
      [new Date(Date.now() + 60_000).toISOString()],
    )).changes, 1);
    assert.equal(await status(origin, first.path, { ...firstHeaders, "x-forwarded-for": "203.0.113.100" }), 429);
    assert.equal(await status(origin, first.path, { cookie: await first.signIn() }), 429);

    const participant = await verifiedHomesParticipant(db, first.user.phoneNumber);
    const mobile = await createHomesMobileSession(db, {
      participantId: participant.id, canonicalPhone: first.user.phoneNumber, platform: "web",
    });
    assert.equal(await status(origin, "/workspace", { cookie: homesMobileSessionCookie(mobile.token).split(";")[0]! }), 429);
    assert.equal(await status(origin, second.path, { cookie: second.cookie }), 200);
  } finally {
    await close(server);
    await db.close();
  }
});

test("configured proxy hops select the client address for Neo Core only", async () => {
  const db = openTestDatabase();
  const server = publicProgrammePaymentServer(db, { TRUSTED_PROXY_HOPS: 2, AUTH_SESSION_SECRET: "short-local-fixture" });
  try {
    await runMigrations(db);
    const origin = await listen(server);
    const headers = { "x-forwarded-for": "192.0.2.1, 198.51.100.9, 203.0.113.7" };
    assert.equal(await status(origin, "/workspace", headers), 401);
    assert.equal((await db.execute(
      "UPDATE rate_limit_buckets SET request_count = 120, reset_at = $1",
      [new Date(Date.now() + 60_000).toISOString()],
    )).changes, 1);
    assert.equal(await status(origin, "/workspace", { "x-forwarded-for": "192.0.2.2, 198.51.100.9, 203.0.113.7" }), 429);
    assert.equal(await status(origin, "/workspace", { "x-forwarded-for": "192.0.2.1, 198.51.100.10, 203.0.113.7" }), 401);
    assert.equal(await status(origin, "/workspace", { "x-forwarded-for": "198.51.100.9" }), 401);
    assert.equal(await status(origin, "/workspace", { "x-forwarded-for": "malformed, 203.0.113.7" }), 401);

    const neoBuckets = await db.query<{ request_count: number }>("SELECT request_count FROM rate_limit_buckets ORDER BY request_count");
    assert.deepEqual(neoBuckets.map((bucket) => bucket.request_count), [1, 2, 121]);
    for (const path of ["/api/homes/auth/challenge", "/seller/claim"]) {
      const response = await fetch(origin + path, {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}",
      });
      await response.arrayBuffer();
    }
    const sharedKeys = await db.query<{ bucket_key: string }>(
      "SELECT bucket_key FROM rate_limit_buckets WHERE bucket_key LIKE 'auth:%' ORDER BY bucket_key",
    );
    assert.equal(sharedKeys.length, 2);
    assert.ok(sharedKeys.every(({ bucket_key }) => /^auth:[a-f0-9]{64}:POST:\/(?:api\/homes\/auth\/challenge|seller\/claim)$/.test(bucket_key)));
  } finally {
    await close(server);
    await db.close();
  }
});

test("malformed seller and workspace paths return 400 and log only a fixed path", async () => {
  const db = openTestDatabase();
  const events: StructuredLogEvent[] = [];
  const server = publicProgrammePaymentServer(db, {}, createObservability({ write: (line) => events.push(JSON.parse(line)) }));
  try {
    const origin = await listen(server);
    const paths = [
      "/seller/programmes/private-seller-%ZZ/review",
      "/workspace/documents/private-workspace-%E0%A4",
      "/%73eller/private-root-%",
    ];
    const statuses = [];
    for (const path of paths) statuses.push(await status(origin, path, {}));
    assert.doesNotMatch(JSON.stringify(events), /private-(seller|workspace|root)/);
    assert.deepEqual(statuses, [400, 400, 400]);
    assert.deepEqual(events.map(({ event, path, status }) => [event, path, status]), [
      ["http.request", "/invalid-path", 400],
      ["http.request", "/invalid-path", 400],
      ["http.request", "/invalid-path", 400],
    ]);
  } finally {
    await close(server);
    await db.close();
  }
});

async function organiser(db: AppDatabase, name: string, phoneNumber: string) {
  const user = await createUser(db, { phoneNumber, name, roles: ["merchant_owner"] });
  const workspace = await createNeoWorkspace(db, { actorUserId: user.id, name, environment: "test" });
  const address = await createAddress(db, {
    userId: user.id, recipientName: name, phoneNumber, line1: "Programme Office", city: "Abuja", state: "FCT",
  });
  await createMerchant(db, {
    ownerUserId: user.id, pickupAddressId: address.id, whatsappNumber: phoneNumber,
    businessName: name, category: "services", status: "active", verificationStatus: "verified", kycLevel: "basic",
  });
  const signIn = async () => {
    const challenge = await createSellerAuthChallenge(db, phoneNumber);
    const session = await verifySellerAuthChallenge(db, challenge.token);
    return sellerSessionCookie(session, sessionSecret).split(";")[0]!;
  };
  return { user, path: `/seller/programmes/${workspace.id}/create`, cookie: await signIn(), signIn };
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function status(origin: string, path: string, headers: Record<string, string>) {
  const response = await fetch(origin + path, { headers, redirect: "manual" });
  await response.arrayBuffer();
  return response.status;
}

async function close(server: Server) {
  server.closeAllConnections();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
}
