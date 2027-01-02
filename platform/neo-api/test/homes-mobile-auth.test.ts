import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import type { Server } from "node:http";

import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import { processHomesConversation } from "../../../whatsapp/neo-homes/src/homes-conversation";
import { distanceMoverFixture } from "./homes-distance-mover-fixture";
import { type HomesParticipantOverview, HomesMobileAuthError, consumeHomesMobileAuthChallenge, createHomesMobileAuthChallenge, resolveHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { createOrResumeHomesListingDraft, updateHomesListingDetails } from "../src/homes/homes-listings";
import { registerHomesDeviceToken } from "../src/homes/mobile-privacy-notifications/devices";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";

const TENANT_ID = "neo-homes";
const ROUTE_ID = "homes-primary";
const PHONE_A = "+2348000000071";
const PHONE_B = "+2348000000072";

function authRoute(domain: "homes" | "commerce", environment: "test" | "staging" | "production" = "test") {
  return {
    routeId: `${domain}-primary`, businessAccountId: `${domain}-local`, phoneNumberId: `${domain}-local`,
    displayPhoneNumber: domain === "homes" ? "+2348000001998" : "+2348000001999", tenantId: domain === "homes" ? TENANT_ID : "neo", domain,
    environment, eventContractVersion: `neo-${domain}-provider-events-v1`, turnContractVersion: `neo-${domain}-whatsapp-turn-v1`,
    credentialProfileId: `${domain}-mock`, credentialVersion: "test-only", featureProfileId: domain,
    templateProfileId: domain, flowProfileId: domain, evidenceProfileId: domain, enabled: true,
  };
}

const testEnv: RuntimeEnv = {
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1:3000",
  DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5549/neo_test",
  PROCESS_ROLE: "web",
  RUN_LIVE_INTEGRATION_TESTS: false,
  MOCK_WHATSAPP_PROVIDER: true,
  MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true,
  MOCK_IDENTITY_PROVIDER: true,
  MOCK_UPLOAD_PROVIDER: true,
  AUTH_SESSION_SECRET: "homes-mobile-session-secret",
};

test("a WhatsApp Homes conversation shows the same records in the mobile account", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const server = createAppServer({ db, env: testEnv });
  const baseUrl = await listen(server);
  try {
    const event: WhatsAppInboundWebhookEvent = {
      eventId: "whatsapp-demand-1",
      providerMessageId: "whatsapp-demand-1",
      fromPhoneNumber: PHONE_A,
      messageType: "text",
      body: "Abeg I need 2 bedroom around Gwarinpa, nothing pass \u20a64m.",
      rawPayload: {},
    };
    await processHomesConversation(db, {
      tenantId: TENANT_ID,
      conversationIdentity: `${ROUTE_ID}:${PHONE_A}`,
      routeId: ROUTE_ID,
      sourceEventId: event.eventId,
      traceId: "trace-whatsapp-demand",
      event,
      provider: mockWhatsAppProvider,
      now: new Date().toISOString(),
    });
    const participantBefore = await db.queryOne<{ id: string }>(
      "SELECT id FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2",
      [TENANT_ID, PHONE_A],
    );
    assert.ok(participantBefore, "the WhatsApp conversation must create the canonical participant");

    const challenge = await postJson(`${baseUrl}/api/homes/auth/challenge`, { phone: "0800 000 0071" });
    assert.equal(challenge.status, 200);
    const challengeBody = challenge.body as { challengeId: string; maskedPhone: string; verificationCodePreview?: string; canonicalPhone: string };
    assert.equal(challengeBody.canonicalPhone, PHONE_A);
    assert.equal(challengeBody.maskedPhone, "\u2022\u2022\u2022\u2022 0071");
    assert.ok(challengeBody.verificationCodePreview, "the mock delivery channel must expose the code for local verification");

    const wrong = await postJson(`${baseUrl}/api/homes/auth/verify`, { challengeId: challengeBody.challengeId, code: "000000" });
    assert.equal(wrong.status, 401);
    assert.equal((wrong.body as { error: string }).error, "invalid_verification_code");

    const verified = await postJson(`${baseUrl}/api/homes/auth/verify`, { challengeId: challengeBody.challengeId, code: challengeBody.verificationCodePreview });
    assert.equal(verified.status, 200);
    const verifiedBody = verified.body as {
      token: string;
      session: { sessionId: string; participantId: string; canonicalPhone: string; conversationIdentity: string; isStaff: boolean };
      user: { id: string; participantId: string };
      overview: { maskedPhone: string; counts: { searches: number }; searches: Array<{ id: string; status: string; apartmentType: string | null; areaLabel: string | null; notificationConsent: boolean }> };
    };
    assert.equal(verifiedBody.session.participantId, participantBefore.id);
    assert.equal(verifiedBody.session.canonicalPhone, PHONE_A);
    assert.equal(verifiedBody.session.conversationIdentity, `whatsapp:${PHONE_A}`);
    assert.equal(verifiedBody.session.isStaff, false);
    assert.equal(verifiedBody.user.id, participantBefore.id);
    assert.equal(verifiedBody.overview.counts.searches, 1);
    assert.equal(verifiedBody.overview.searches[0]?.id, (await db.queryOne<{ id: string }>("SELECT id FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2", [TENANT_ID, participantBefore.id]))?.id);
    assert.ok(verifiedBody.overview.searches[0]?.id, "the WhatsApp search must be visible in the mobile overview");
    assert.equal(verifiedBody.overview.searches[0]?.apartmentType, "2 bedroom");
    assert.equal(verifiedBody.overview.searches[0]?.areaLabel, "Gwarinpa");

    const me = await fetch(`${baseUrl}/api/homes/me`, { headers: { Authorization: `Bearer ${verifiedBody.token}` } });
    assert.equal(me.status, 200);
    const meBody = (await me.json()) as { overview: { searches: Array<{ id: string }> } };
    assert.equal(meBody.overview.searches[0]?.id, verifiedBody.overview.searches[0]?.id);

    const restore = () => fetch(`${baseUrl}/api/homes/auth/session?view=restore`, { headers: { Authorization: `Bearer ${verifiedBody.token}` } });
    const restored = await restore();
    assert.equal(restored.headers.get("cache-control"), "no-store");
    const compact = await restored.json() as { overview: unknown };
    assert.deepEqual(compact.overview, {
      maskedPhone: verifiedBody.overview.maskedPhone,
      counts: { searches: 1, listings: 0, matches: 0 },
      searches: verifiedBody.overview.searches, visits: [], listings: [], matches: [],
    });

    const anonymous = await fetch(`${baseUrl}/api/homes/me`);
    assert.equal(anonymous.status, 401);

    const device = await registerHomesDeviceToken(db, { tenantId: TENANT_ID, participantId: verifiedBody.session.participantId, sessionId: verifiedBody.session.sessionId, platform: "ios", pushToken: "local-signout-device-proof" });
    const signOut = await postJson(`${baseUrl}/api/homes/auth/sign-out`, {}, { Authorization: `Bearer ${verifiedBody.token}` });
    assert.equal(signOut.status, 200);
    assert.deepEqual(await (await restore()).json(), { ok: true, user: null, session: null, overview: null });
    const deviceAfter = await db.queryOne<{ status: string }>("SELECT status FROM homes_mobile_device_tokens WHERE id = $1", [device.token.id]);
    assert.equal(deviceAfter?.status, "revoked", "sign-out must revoke the session's device registration in the same transaction");
    const afterSignOut = await fetch(`${baseUrl}/api/homes/me`, { headers: { Authorization: `Bearer ${verifiedBody.token}` } });
    assert.equal(afterSignOut.status, 401, "a revoked session must not stay usable");
  } finally {
    await close(server);
    await db.close();
  }
});

test("verification codes cannot be replayed, reused by another number, or expired", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const server = createAppServer({ db, env: testEnv });
  const baseUrl = await listen(server);
  try {
    const challenge = await postJson(`${baseUrl}/api/homes/auth/challenge`, { phone: PHONE_B });
    const challengeBody = challenge.body as { challengeId: string; verificationCodePreview: string };
    const first = await postJson(`${baseUrl}/api/homes/auth/verify`, { challengeId: challengeBody.challengeId, code: challengeBody.verificationCodePreview });
    assert.equal(first.status, 200);
    const replay = await postJson(`${baseUrl}/api/homes/auth/verify`, { challengeId: challengeBody.challengeId, code: challengeBody.verificationCodePreview });
    assert.equal(replay.status, 409);
    assert.equal((replay.body as { error: string }).error, "challenge_consumed");

    const unknown = await postJson(`${baseUrl}/api/homes/auth/verify`, { challengeId: "00000000-0000-4000-8000-000000000000", code: "123456" });
    assert.equal(unknown.status, 404);
    assert.equal((unknown.body as { error: string }).error, "challenge_not_found");

    const rateLimited = await postJson(`${baseUrl}/api/homes/auth/challenge`, { phone: PHONE_B });
    assert.equal(rateLimited.status, 429);
    assert.equal((rateLimited.body as { error: string }).error, "challenge_rate_limited");
  } finally {
    await close(server);
    await db.close();
  }
});

test("each mobile participant only sees their own Homes records", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const server = createAppServer({ db, env: testEnv });
  const baseUrl = await listen(server);
  try {
    const listing = await createOrResumeHomesListingDraft(db, {
      tenantId: TENANT_ID,
      actorId: PHONE_A,
      phoneNumber: PHONE_A,
      conversationIdentity: `${ROUTE_ID}:${PHONE_A}`,
      sourceRouteId: ROUTE_ID,
      sourceEventId: "listing-start",
      traceId: "trace-listing-start",
      now: new Date().toISOString(),
    });
    await updateHomesListingDetails(db, {
      tenantId: TENANT_ID,
      actorId: PHONE_A,
      ownerParticipantId: listing.participant.id,
      listingId: listing.listing.id,
      conversationIdentity: `${ROUTE_ID}:${PHONE_A}`,
      expectedVersion: listing.listing.version,
      apartmentType: "2 bedroom flat",
      rentMinorUnits: 4_500_000_00,
      rentPeriod: "annual",
      areaLabel: "Wuse 2, Abuja",
      sourceEventId: "listing-details",
      traceId: "trace-listing-details",
      now: new Date().toISOString(),
    });

    const tokenA = await signIn(baseUrl, PHONE_A);
    const tokenB = await signIn(baseUrl, PHONE_B);

    const overviewA = await meOverview(baseUrl, tokenA);
    assert.equal(overviewA.counts.listings, 1);
    assert.equal(overviewA.listings[0]?.id, listing.listing.id);
    assert.equal(overviewA.listings[0]?.areaLabel, "Wuse 2, Abuja");
    assert.equal(overviewA.listings[0]?.hasExactLocation, false);

    await distanceMoverFixture(db, listing.participant.id);
    await distanceMoverFixture(db, listing.participant.id);
    const sessionOverview = async (token: string, query = "") => {
      const response = await fetch(`${baseUrl}/api/homes/auth/session${query}`, { headers: { Authorization: `Bearer ${token}` } });
      return (await response.json() as { overview: HomesParticipantOverview }).overview;
    };
    const full = await sessionOverview(tokenA);
    const compact = await sessionOverview(tokenA, "?view=restore");
    assert.equal(full.matches.length, 2);
    assert.equal(compact.counts.matches, 2);
    assert.deepEqual(compact.matches, full.matches.slice(0, 1).map(({ id, role, annualTotalMinorUnits, distanceKm, distanceEvidenceType }) => ({
      id, role, annualTotalMinorUnits, distanceKm, distanceEvidenceType,
    })));
    assert.equal(full.listings.length, 3);
    assert.deepEqual(compact.listings, full.listings.map(({ id, status, apartmentType, areaLabel, rentMinorUnits, rentPeriod }) => ({
      id, status, apartmentType, areaLabel, rentMinorUnits, rentPeriod,
    })));
    assert.deepEqual((await sessionOverview(tokenB, "?view=restore")).listings, []);

    const overviewB = await meOverview(baseUrl, tokenB);
    assert.equal(overviewB.counts.listings, 0);
    assert.equal(overviewB.counts.searches, 0);
    assert.equal(overviewB.participantId !== overviewA.participantId, true);
  } finally {
    await close(server);
    await db.close();
  }
});

test("mobile sessions survive a restart and stay scoped to one tenant", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const server = createAppServer({ db, env: testEnv });
  const baseUrl = await listen(server);
  try {
    const token = await signIn(baseUrl, PHONE_A);
    assert.equal(await resolveHomesMobileSession(db, { tenantId: "other-tenant", token }), undefined);
    const schema = (await db.queryOne<{ current_schema: string }>("SELECT current_schema() AS current_schema"))?.current_schema;
    assert.ok(schema);
    const restarted = openDatabase(testPostgresDatabaseUrl(), { schema });
    try {
      const restartedServer = createAppServer({ db: restarted, env: testEnv });
      const restartedBase = await listen(restartedServer);
      const response = await fetch(`${restartedBase}/api/homes/me`, { headers: { Authorization: `Bearer ${token}` } });
      await close(restartedServer);
      assert.equal(response.status, 200);
      const body = (await response.json()) as { user: { participantId: string } };
      assert.ok(body.user.participantId);
    } finally {
      await restarted.close();
    }
  } finally {
    await close(server);
    await db.close();
  }
});

test("an expired verification code can never be used", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const issued = await createHomesMobileAuthChallenge(db, { phoneNumber: PHONE_B, now: "2026-10-01T10:00:00.000Z" });
    await assert.rejects(
      () => consumeHomesMobileAuthChallenge(db, { challengeId: issued.challengeId, code: issued.code, now: "2026-10-01T10:11:00.000Z" }),
      (error: Error) => error instanceof HomesMobileAuthError && error.code === "challenge_expired",
    );
    const stillValid = await consumeHomesMobileAuthChallenge(db, { challengeId: issued.challengeId, code: issued.code, now: "2026-10-01T10:09:00.000Z" });
    assert.ok(stillValid.participantId);
  } finally {
    await db.close();
  }
});

test("incorrect attempts persist, exhaust the limit and serialize code replay", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const issued = await createHomesMobileAuthChallenge(db, { phoneNumber: PHONE_A });
    const wrong = issued.code === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await assert.rejects(() => consumeHomesMobileAuthChallenge(db, { challengeId: issued.challengeId, code: wrong }),
        (error: Error) => error instanceof HomesMobileAuthError && error.code === "invalid_verification_code");
    }
    assert.equal((await db.queryOne<{ attempts: number }>("SELECT attempts FROM homes_mobile_auth_challenges WHERE id = $1", [issued.challengeId]))?.attempts, 5);
    await assert.rejects(() => consumeHomesMobileAuthChallenge(db, { challengeId: issued.challengeId, code: issued.code }),
      (error: Error) => error instanceof HomesMobileAuthError && error.code === "challenge_attempts_exceeded");
    const next = await createHomesMobileAuthChallenge(db, { phoneNumber: PHONE_B });
    const results = await Promise.allSettled([1, 2].map(() => consumeHomesMobileAuthChallenge(db, { challengeId: next.challengeId, code: next.code })));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  } finally { await db.close(); }
});

test("profile survives session refresh, malformed bodies fail, production mock codes stay private", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const server = createAppServer({ db, env: testEnv });
  const base = await listen(server);
  try {
    const token = await signIn(base, PHONE_A);
    const headers = { Authorization: `Bearer ${token}` };
    const saved = await fetch(`${base}/api/homes/me/profile`, { method: "PATCH", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ firstName: "Local", lastName: "Tester", location: "Abuja" }) });
    assert.equal(saved.status, 200);
    const session = await fetch(`${base}/api/homes/auth/session`, { headers });
    const body = await session.json() as { user: { firstName: string; lastName: string; location: string } };
    assert.equal(body.user.firstName, "Local");
    assert.equal(body.user.lastName, "Tester");
    assert.equal(body.user.location, "Abuja");
    for (const invalid of [null, [], true]) {
      assert.equal((await postJson(`${base}/api/homes/auth/challenge`, invalid)).status, 400);
    }
    const web = await postJson(`${base}/api/homes/auth/challenge`, { phone: PHONE_B, tenantId: "untrusted-tenant" });
    assert.equal(web.status, 200);
    assert.equal((await db.queryOne<{ tenant_id: string }>("SELECT tenant_id FROM homes_mobile_auth_challenges WHERE id = $1", [(web.body as { challengeId: string }).challengeId]))?.tenant_id, TENANT_ID);
  } finally { await close(server); await db.close(); }
  const prodDb = openTestDatabase();
  await runMigrations(prodDb);
  const prod = createAppServer({ db: prodDb, env: { ...testEnv, APP_ENV: "production", HOMES_ENABLED: true } });
  const prodBase = await listen(prod);
  try {
    const challenge = await postJson(`${prodBase}/api/homes/auth/challenge`, { phone: PHONE_A });
    assert.equal(challenge.status, 503);
    assert.equal("verificationCodePreview" in (challenge.body as object), false);
  } finally { await close(prod); await prodDb.close(); }
});

test("canonical auth rejects cross-origin forms, survives lookup failure and bounds aggregate requests", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let failSessionLookup = false;
  const faulty = new Proxy(db, { get(target, key) {
    if (key === "queryOne") return async (sql: string, params?: unknown[]) => {
      if (failSessionLookup && sql.includes("homes_mobile_sessions")) throw new Error("injected session lookup failure");
      return target.queryOne(sql, params);
    };
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const server = createAppServer({ db: faulty, env: testEnv });
  const base = await listen(server);
  try {
    const challenge = (await postJson(`${base}/api/homes/auth/challenge`, { phone: PHONE_A })).body as { challengeId: string; verificationCodePreview: string };
    const payload = { challengeId: challenge.challengeId, code: challenge.verificationCodePreview };
    const cross = await fetch(`${base}/api/homes/auth/verify`, { method: "POST", headers: { origin: "https://attacker.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" }, body: JSON.stringify(payload) });
    assert.equal(cross.status, 403);
    assert.equal(cross.headers.has("set-cookie"), false);
    const form = await fetch(`${base}/api/homes/auth/verify`, { method: "POST", headers: { origin: base, "content-type": "text/plain" }, body: JSON.stringify(payload) });
    assert.equal(form.status, 415);
    const signed = await postJson(`${base}/api/homes/auth/verify`, payload, { origin: base, "X-Roam-Platform": "native" });
    assert.equal(signed.status, 200);
    const token = (signed.body as { token: string }).token;
    const headers = { Authorization: `Bearer ${token}` };
    failSessionLookup = true;
    assert.equal((await postJson(`${base}/api/homes/auth/sign-out`, {}, headers)).status, 500);
    assert.equal((await fetch(`${base}/api/homes/auth/session`, { headers })).status, 500);
    failSessionLookup = false;
    assert.equal((await fetch(`${base}/api/homes/me`, { headers })).status, 200);
    const crossProfile = await fetch(`${base}/api/homes/me/profile`, { method: "PATCH", headers: { ...headers, origin: "https://attacker.example", "content-type": "application/json" }, body: JSON.stringify({ firstName: "CrossOrigin" }) });
    assert.equal(crossProfile.status, 403);
    assert.equal((await postJson(`${base}/api/homes/auth/sign-out`, {}, headers)).status, 200);
    assert.equal((await fetch(`${base}/api/homes/me`, { headers })).status, 401);
    for (let index = 0; index < 9; index += 1) {
      const response = await postJson(`${base}/api/homes/auth/challenge`, { phone: `+23480000001${String(index).padStart(2, "0")}` }, { "x-forwarded-for": `192.0.2.${index}` });
      assert.equal(response.status, 200);
    }
    const limited = await postJson(`${base}/api/homes/auth/challenge`, { phone: "+2348000000200" });
    assert.equal(limited.status, 429);
    assert.equal(Number((await db.queryOne<{ count: string }>("SELECT count(*) AS count FROM homes_mobile_auth_challenges"))?.count), 10);
  } finally { await close(server); await db.close(); }
});

test("production beta admission applies before verification returns a session, including removed approval", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const env: RuntimeEnv = { ...testEnv, APP_ENV: "production", WHATSAPP_DELIVERY_MODE: "outbox", HOMES_ENABLED: true, HOMES_CLOSED_BETA_ENABLED: true, HOMES_OPEN_BETA_ENABLED: false, HOMES_CLOSED_BETA_PHONE_NUMBERS: [PHONE_A, PHONE_B], WHATSAPP_NUMBER_ROUTES: JSON.stringify([authRoute("homes", "production")]) };
  let sent = 0;
  const provider = { ...mockWhatsAppProvider, name: "meta" as const, async sendMessage() { sent++; throw new Error("No provider sends allowed in admission test"); } };
  const server = createAppServer({ db, env, whatsappProvider: provider });
  const base = await listen(server);
  try {
    const blocked = await createHomesMobileAuthChallenge(db, { phoneNumber: PHONE_B });
    const approved = await createHomesMobileAuthChallenge(db, { phoneNumber: PHONE_A });
    env.HOMES_CLOSED_BETA_PHONE_NUMBERS = [PHONE_A];
    const denied = await postJson(`${base}/api/homes/auth/verify`, { challengeId: blocked.challengeId, code: blocked.code });
    assert.equal(denied.status, 403);
    assert.equal((denied.body as { error: string }).error, "tester_required");
    assert.equal("token" in (denied.body as object), false);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT count(*) AS count FROM homes_mobile_sessions"))?.count), 0);
    const successful = await postJson(`${base}/api/homes/auth/verify`, { challengeId: approved.challengeId, code: approved.code });
    assert.equal(successful.status, 200);
    const token = (successful.body as { token: string }).token;
    const headers = { Authorization: `Bearer ${token}` };
    env.HOMES_CLOSED_BETA_PHONE_NUMBERS = [];
    assert.equal((await fetch(`${base}/api/homes/me`, { headers })).status, 403);
    assert.equal((await postJson(`${base}/api/homes/auth/sign-out`, {}, headers)).status, 200);
    assert.equal((await fetch(`${base}/api/homes/me`, { headers })).status, 401);
    const deniedChallenge = await postJson(`${base}/api/homes/auth/challenge`, { phone: "+2348000000076" });
    assert.equal(deniedChallenge.status, 403);
    assert.equal(sent, 0);
  } finally { await close(server); await db.close(); }
});

type Overview = {
  participantId: string;
  counts: { searches: number; listings: number };
  searches: Array<{ id: string; status: string }>;
  listings: Array<{ id: string; areaLabel: string | null; hasExactLocation: boolean }>;
};

async function signIn(baseUrl: string, phone: string): Promise<string> {
  const challenge = await postJson(`${baseUrl}/api/homes/auth/challenge`, { phone });
  const challengeBody = challenge.body as { challengeId: string; verificationCodePreview: string };
  const verified = await postJson(`${baseUrl}/api/homes/auth/verify`, { challengeId: challengeBody.challengeId, code: challengeBody.verificationCodePreview });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return (verified.body as { token: string }).token;
}

async function meOverview(baseUrl: string, token: string): Promise<Overview> {
  const response = await fetch(`${baseUrl}/api/homes/me`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { overview: Overview };
  return body.overview;
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("challenge delivery uses the approved authentication template", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const sent: Array<{ messageType?: string; template?: { name?: string; languageCode?: string; components?: unknown[] } }> = [];
  const provider = {
    ...mockWhatsAppProvider,
    name: "meta",
    async sendMessage(message: { messageType?: string; template?: { name?: string; languageCode?: string; components?: unknown[] } }) {
      sent.push({ messageType: message.messageType, template: message.template });
      return { providerMessageId: "template-1", status: "sent" as const };
    },
  };
  const server = createAppServer({ db, env: testEnv, whatsappProvider: provider as never });
  const baseUrl = await listen(server);
  try {
    const response = await postJson(`${baseUrl}/api/homes/auth/challenge`, { phone: "+2348000000091" });
    assert.equal(response.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.messageType, "template");
    assert.equal(sent[0]?.template?.name, "neo_homes_auth_v1");
    assert.equal(sent[0]?.template?.languageCode, "en_US");
    const params = (sent[0]?.template?.components?.[0] as { parameters?: Array<{ text?: string }> })?.parameters;
    assert.match(String(params?.[0]?.text ?? ""), /^\d{6}$/);
    assert.equal("verificationCodePreview" in (response.body as object), false);
  } finally {
    await close(server);
    await db.close();
  }
});

test("mobile verification uses the Homes route provider and never the default Commerce provider", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const sent = { homes: 0, commerce: 0 };
  const provider = (domain: keyof typeof sent) => ({
    ...mockWhatsAppProvider,
    name: "meta" as const,
    async sendMessage() { sent[domain]++; return { providerMessageId: `${domain}-auth`, status: "sent" as const }; },
  });
  const commerce = provider("commerce");
  const server = createAppServer({ db, env: { ...testEnv, WHATSAPP_NUMBER_ROUTES: JSON.stringify([authRoute("homes"), authRoute("commerce")]) },
    whatsappProvider: commerce, whatsappProvidersByRouteId: new Map([[ROUTE_ID, provider("homes")], ["commerce-primary", commerce]]) });
  const baseUrl = await listen(server);
  try {
    const response = await postJson(`${baseUrl}/api/homes/auth/challenge`, { phone: PHONE_A });
    assert.equal(response.status, 200);
    assert.deepEqual(sent, { homes: 1, commerce: 0 });
  } finally { await close(server); await db.close(); }
});

test("production verification fails closed without an enabled Homes route", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let sent = 0;
  const server = createAppServer({ db, env: { ...testEnv, APP_ENV: "production", HOMES_ENABLED: true, HOMES_OPEN_BETA_ENABLED: true },
    whatsappProvider: { ...mockWhatsAppProvider, name: "meta", async sendMessage() { sent++; return { providerMessageId: "unexpected" }; } } });
  const baseUrl = await listen(server);
  try {
    const response = await postJson(`${baseUrl}/api/homes/auth/challenge`, { phone: PHONE_A });
    assert.equal(response.status, 503);
    assert.equal((response.body as { error: string }).error, "verification_unavailable");
    assert.equal(sent, 0);
  } finally { await close(server); await db.close(); }
});

test("outbox sign-in queues a reference without sending or storing its verification template", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  let sent = 0;
  const provider = { ...mockWhatsAppProvider, name: "meta", async sendMessage() { sent++; return { providerMessageId: "queued-auth" }; } };
  const server = createAppServer({ db, env: { ...testEnv, WHATSAPP_DELIVERY_MODE: "outbox", WHATSAPP_NUMBER_ROUTES: JSON.stringify([authRoute("homes")]) }, whatsappProvider: provider, whatsappProvidersByRouteId: new Map([[ROUTE_ID, provider]]) });
  const baseUrl = await listen(server);
  try {
    const response = await postJson(`${baseUrl}/api/homes/auth/challenge`, { phone: PHONE_A });
    assert.equal(response.status, 200);
    assert.equal(sent, 0);
    const body = response.body as { deliveryStatus: string; verificationCodePreview?: string; challengeId: string };
    assert.equal(body.deliveryStatus, "queued");
    assert.equal(body.verificationCodePreview, undefined);
    const commands = await db.query<{ tenant_id: string; domain: string; canonical_payload_json: string; idempotency_key: string }>("SELECT tenant_id, domain, canonical_payload_json, idempotency_key FROM outbox_commands");
    assert.equal(commands.length, 1);
    const payload = JSON.parse(commands[0].canonical_payload_json);
    assert.equal(commands[0].tenant_id, TENANT_ID);
    assert.equal(commands[0].domain, "homes");
    assert.equal(commands[0].idempotency_key, `homes_auth_challenge:${body.challengeId}`);
    assert.equal(payload.challengeId, body.challengeId);
    assert.equal(payload.routeId, ROUTE_ID);
    assert.deepEqual(payload.message, { messageType: "template", toPhoneNumber: PHONE_A });
    assert.equal(payload.code, undefined);
    assert.equal(payload.template, undefined);
  } finally { await close(server); await db.close(); }
});

test("queued sign-in fails closed before insertion and rolls back a failed enqueue", async () => {
  const db = openTestDatabase(); await runMigrations(db);
  let sent = 0;
  const provider = { ...mockWhatsAppProvider, name: "meta", async sendMessage() { sent++; return { providerMessageId: "must-not-send" }; } };
  try {
    const variants: Partial<RuntimeEnv>[] = [
      { AUTH_SESSION_SECRET: "" },
      { WHATSAPP_NUMBER_ROUTES: JSON.stringify([{ ...authRoute("homes"), enabled: false }]) },
      { WHATSAPP_NUMBER_ROUTES: JSON.stringify([authRoute("commerce")]) },
      { APP_ENV: "production", WHATSAPP_DELIVERY_MODE: "direct", HOMES_ENABLED: true, HOMES_OPEN_BETA_ENABLED: true, WHATSAPP_NUMBER_ROUTES: JSON.stringify([authRoute("homes", "production")]) },
    ];
    for (const variant of variants) {
      const server = createAppServer({ db, env: { ...testEnv, WHATSAPP_DELIVERY_MODE: "outbox", WHATSAPP_NUMBER_ROUTES: JSON.stringify([authRoute("homes")]), ...variant }, whatsappProvider: provider, whatsappProvidersByRouteId: new Map([[ROUTE_ID, provider]]) });
      const base = await listen(server);
      try { assert.equal((await postJson(`${base}/api/homes/auth/challenge`, { phone: PHONE_A })).status, 503); }
      finally { await close(server); }
    }
    const execute = db.execute.bind(db);
    db.execute = async (sql, params) => {
      if (sql.includes("INSERT INTO outbox_commands")) throw new Error("Injected queue insertion failure");
      return await execute(sql, params);
    };
    const server = createAppServer({ db, env: { ...testEnv, WHATSAPP_DELIVERY_MODE: "outbox", WHATSAPP_NUMBER_ROUTES: JSON.stringify([authRoute("homes")]) }, whatsappProvider: provider, whatsappProvidersByRouteId: new Map([[ROUTE_ID, provider]]) });
    const base = await listen(server);
    try { assert.equal((await postJson(`${base}/api/homes/auth/challenge`, { phone: PHONE_A })).status, 500); }
    finally { await close(server); db.execute = execute; }
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_mobile_auth_challenges"))?.count), 0);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands"))?.count), 0);
    assert.equal(sent, 0);
  } finally { await db.close(); }
});

test("staging OTP queues without verificationCodePreview", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const env: RuntimeEnv = {
    ...testEnv, DATABASE_URL: testPostgresDatabaseUrl(), APP_ENV: "staging",
    APP_URL: "https://staging.example.test", AUTH_SESSION_SECRET: "synthetic-staging-auth-secret-for-test",
    PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-otp", MOCK_NIN_PROVIDER: true,
    PRODUCTION_FORBIDDEN_HOSTS: ["production.example.test"],
    PRODUCTION_FORBIDDEN_DB_HOSTS: ["db.production.example.test"],
    PRODUCTION_FORBIDDEN_WABA_IDS: ["10001"], PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: ["20001"],
    STAGING_ALLOWED_RECIPIENT_PHONES: [PHONE_A],
    HOMES_ENABLED: true, HOMES_CLOSED_BETA_ENABLED: true, HOMES_CLOSED_BETA_PHONE_NUMBERS: [PHONE_A],
    WHATSAPP_DELIVERY_MODE: "outbox",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([
      { ...authRoute("homes", "staging"), businessAccountId: "10002", phoneNumberId: "20002" },
      { ...authRoute("commerce", "staging"), businessAccountId: "10002", phoneNumberId: "20003" },
    ]),
  };
  const provider = { ...mockWhatsAppProvider, name: "meta" as const, sendMessage() { throw new Error("No direct provider call expected"); } };
  let server: Server | undefined;
  try {
    server = createAppServer({ db, env, whatsappProvider: provider });
    const base = await listen(server);
    const challenge = await postJson(`${base}/api/homes/auth/challenge`, { phone: PHONE_A });
    assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
    assert.equal((challenge.body as { deliveryStatus: string }).deliveryStatus, "queued");
    assert.equal("verificationCodePreview" in (challenge.body as object), false);
    const denied = await postJson(`${base}/api/homes/auth/challenge`, { phone: PHONE_B });
    assert.equal(denied.status, 403);
    assert.equal("verificationCodePreview" in (denied.body as object), false);
  } finally {
    if (server?.listening) await close(server);
    await db.close();
  }
});
