import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import test from "node:test";

import {
  issueOwnerChallenge, OwnerSessionError, resolveOwnerRoute, revokeOwnerSession, verifyOwnerChallenge, withCommerceOwner,
  type OwnerChallengeDelivery, type OwnerRoute,
} from "../src/commerce/owner-session";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createAppServer, personalSaleEntry } from "../src/entry/dev-server";
import { resolveNeoProgrammeSession } from "../src/entry/neo-programme-session";
import { webResponseForRequest } from "../src/entry/web";
import { createHomesMobileSession, resolveHomesMobileSession } from "../src/homes/homes-mobile-auth";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { purgeExpiredCanonicalIdentityProofs } from "../src/shared/identity";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import type { UploadStorage } from "../src/shared/uploads";
import { insertFixtureHomesParticipant, insertFixtureUser } from "./canonical-participant-fixture";

const SECRET = "owner-session-test-secret";
const COMMERCE_ONLY = "+2348000000301";
const LINKED = "+2348000000302";
const UNKNOWN = "+2348000000399";

const channelRoute = (routeId: string, domain = "commerce", tenantId = "neo") =>
  ({ routeId, tenantId, domain, channel: "whatsapp", environment: "test", enabled: true }) as ChannelRoute;
const route: OwnerRoute = { routeId: "commerce-primary", tenantId: "neo" };

function mailbox() {
  const sent: { phoneNumber: string; code: string }[] = [];
  const delivery: OwnerChallengeDelivery = { deliver: async message => { sent.push(message); } };
  return { sent, delivery, last: () => sent.at(-1)!.code };
}
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const minutes = (count: number) => count * 60_000;
const wrong = (code: string) => code === "000000" ? "000001" : "000000";

async function seed(db: AppDatabase) {
  await runMigrations(db);
  await insertFixtureUser(db, "commerce-only", COMMERCE_ONLY);
  await insertFixtureUser(db, "linked", LINKED, '["buyer"]');
  await insertFixtureHomesParticipant(db, "linked-home", LINKED);
  await db.execute("UPDATE homes_participants SET user_id = 'linked' WHERE id = 'linked-home'");
}

async function records(db: AppDatabase) {
  return await db.queryOne(`SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM homes_participants) AS homes,
    (SELECT count(*)::int FROM merchants) AS merchants, (SELECT string_agg(roles_json, ',' ORDER BY id) FROM users) AS roles`);
}

async function signIn(db: AppDatabase, phoneNumber: string, box = mailbox(), at = ago(0), previousToken?: string) {
  const { challengeId } = await issueOwnerChallenge(db, { route, phoneNumber, secret: SECRET, delivery: box.delivery, now: at });
  const session = await verifyOwnerChallenge(db, { route, challengeId, code: box.last(), secret: SECRET, previousToken });
  assert.ok(session, "a fresh code signs in");
  return session.token;
}

const who = async (db: AppDatabase, token: string | undefined, using = route) =>
  (await withCommerceOwner(db, { route: using, token }, async (_tx, owner) => owner.userId))?.value;

test("a Commerce-only owner and a linked owner sign in without creating a participant, role or shop", async () => {
  const db = openTestDatabase();
  try {
    await seed(db);
    const before = await records(db);
    assert.equal(await who(db, await signIn(db, "0800 000 0301")), "commerce-only");
    assert.equal(await who(db, await signIn(db, LINKED)), "linked");
    assert.deepEqual(await records(db), before);
    const stored = JSON.stringify([
      await db.query("SELECT * FROM commerce_web_challenges"), await db.query("SELECT phone_proof, code_proof FROM commerce_web_challenges"),
    ]);
    assert.ok(!stored.includes("8000000301"), "a challenge keeps no raw number");
  } finally {
    await db.close();
  }
});

test("unknown, suspended and deleting accounts get the same answer and limits, and never a session", async () => {
  const db = openTestDatabase();
  try {
    await seed(db);
    await insertFixtureUser(db, "suspended", "+2348000000303");
    await db.execute("UPDATE users SET identity_state = 'suspended' WHERE id = 'suspended'");
    await insertFixtureUser(db, "deleting", "+2348000000304");
    await createPrivacyDeletionRequest(db, { userId: "deleting", phoneNumber: "+2348000000304" });
    await insertFixtureUser(db, "erased", "+2348000000305");
    await db.execute("INSERT INTO neo_task_erased_participants (participant_id, privacy_request_id) VALUES ('erased', 'earlier-request')");
    const box = mailbox();
    const before = await records(db);
    for (const phoneNumber of [UNKNOWN, "+2348000000303", "+2348000000304", "+2348000000305"]) {
      const { challengeId } = await issueOwnerChallenge(db, { route, phoneNumber, secret: SECRET, delivery: box.delivery });
      assert.match(challengeId, /^[0-9a-f-]{36}$/);
      assert.equal(await verifyOwnerChallenge(db, { route, challengeId, code: "123456", secret: SECRET }), undefined);
      await assert.rejects(issueOwnerChallenge(db, { route, phoneNumber, secret: SECRET, delivery: box.delivery }),
        (error: unknown) => error instanceof OwnerSessionError && error.code === "challenge_rate_limited");
    }
    assert.deepEqual(box.sent, [], "no code is sent to an unknown, suspended, deleting or erased account");
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(user_id)::int AS count FROM commerce_web_challenges"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM commerce_web_sessions"))?.count, 0);
    assert.deepEqual(await records(db), before);
    await assert.rejects(issueOwnerChallenge(db, { route, phoneNumber: "call me", secret: SECRET, delivery: box.delivery }),
      (error: unknown) => error instanceof OwnerSessionError && error.code === "invalid_phone_number");
  } finally {
    await db.close();
  }
});

test("a code issued before a deletion request is filed signs nobody in", async () => {
  const db = openTestDatabase();
  try {
    await seed(db);
    const box = mailbox();
    const { challengeId } = await issueOwnerChallenge(db, { route, phoneNumber: COMMERCE_ONLY, secret: SECRET, delivery: box.delivery });
    assert.equal(box.sent.length, 1);
    await createPrivacyDeletionRequest(db, { userId: "commerce-only", phoneNumber: COMMERCE_ONLY });
    assert.equal(await verifyOwnerChallenge(db, { route, challengeId, code: box.last(), secret: SECRET }), undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM commerce_web_sessions"))?.count, 0);
  } finally {
    await db.close();
  }
});

test("an account change that lands during verification wins without a deadlock", async () => {
  const db = openTestDatabase();
  try {
    await seed(db);
    const box = mailbox();
    const { challengeId } = await issueOwnerChallenge(db, { route, phoneNumber: COMMERCE_ONLY, secret: SECRET, delivery: box.delivery });
    // Calls made inside a transaction callback join it, so verification starts from outside.
    let locked!: () => void;
    let proceed!: () => void;
    const holding = new Promise<void>(resolve => { locked = resolve; });
    const release = new Promise<void>(resolve => { proceed = resolve; });
    const change = db.transaction(async tx => {
      await tx.query("SELECT id FROM users WHERE id = 'commerce-only' FOR UPDATE");
      locked();
      await release;
      // The trigger now needs the challenge row that verification must not be holding.
      await tx.execute("UPDATE users SET identity_state = 'suspended' WHERE id = 'commerce-only'");
    });
    await holding;
    const verified = verifyOwnerChallenge(db, { route, challengeId, code: box.last(), secret: SECRET });
    verified.catch(() => undefined);
    for (let tries = 0; !(await db.queryOne("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")); tries += 1) {
      assert.ok(tries < 400, "verification waits for the account row");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    proceed();
    await change;
    assert.equal(await verified, undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM commerce_web_sessions"))?.count, 0);
  } finally {
    await db.close();
  }
});

test("a code works once, for the newest challenge, on its route, within its attempts and lifetime", async () => {
  const db = openTestDatabase();
  try {
    await seed(db);
    const box = mailbox();
    const issue = async (at: string) =>
      (await issueOwnerChallenge(db, { route, phoneNumber: COMMERCE_ONLY, secret: SECRET, delivery: box.delivery, now: at })).challengeId;
    const verify = (challengeId: string, code: string, using = route) => verifyOwnerChallenge(db, { route: using, challengeId, code, secret: SECRET });

    const expired = await issue(ago(minutes(11)));
    assert.equal(await verify(expired, box.last()), undefined, "expired");

    const older = await issue(ago(minutes(9)));
    const olderCode = box.last();
    const guessed = await issue(ago(minutes(5)));
    assert.equal(await verify(older, olderCode), undefined, "superseded by a newer code");
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal(await verify(guessed, wrong(box.last())), undefined);
    assert.equal(await verify(guessed, box.last()), undefined, "five wrong codes close the challenge");

    const good = await issue(ago(minutes(3)));
    assert.equal(await verify(good, box.last(), { routeId: "other", tenantId: "neo" }), undefined, "other route");
    assert.equal(await verify(good, box.last(), { routeId: route.routeId, tenantId: "neo-homes" }), undefined, "other tenant");
    assert.ok(await verify(good, box.last()));
    assert.equal(await verify(good, box.last()), undefined, "replay");

    await issue(ago(minutes(2)));
    await assert.rejects(issue(ago(0)), (error: unknown) => error instanceof OwnerSessionError, "five codes in 15 minutes");
  } finally {
    await db.close();
  }
});

test("two requests verifying one code at once create one session", async () => {
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(testPostgresDatabaseUrl(), { schema });
  let peer: AppDatabase | undefined;
  try {
    await seed(db);
    peer = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    await peer.query("SELECT 1");
    const box = mailbox();
    const { challengeId } = await issueOwnerChallenge(db, { route, phoneNumber: COMMERCE_ONLY, secret: SECRET, delivery: box.delivery });
    const results = await Promise.all([db, peer].map(connection =>
      verifyOwnerChallenge(connection, { route, challengeId, code: box.last(), secret: SECRET })));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM commerce_web_sessions"))?.count, 1);
  } finally {
    await peer?.close();
    await db.close();
  }
});

test("a session ends on sign-out, rotation, expiry, route change, suspension, number change or deletion request", async () => {
  const db = openTestDatabase();
  try {
    await seed(db);
    const box = mailbox();
    // Each code is over a minute after the last and still inside its 10 minute lifetime.
    let age = minutes(9.5);
    const fresh = async (previous?: string, phone = COMMERCE_ONLY) => signIn(db, phone, box, ago(age -= minutes(1.2)), previous);

    const first = await fresh();
    assert.equal(await who(db, undefined), undefined);
    assert.equal(await who(db, first, { routeId: "other", tenantId: "neo" }), undefined);
    const second = await fresh(first);
    assert.equal(await who(db, first), undefined, "a new sign-in replaces the browser's session");
    await revokeOwnerSession(db, { token: second });
    assert.equal(await who(db, second), undefined, "sign-out");

    const third = await fresh();
    await db.execute("UPDATE commerce_web_sessions SET expires_at = now() - interval '1 second' WHERE revoked_at IS NULL");
    assert.equal(await who(db, third), undefined, "expiry");

    const fourth = await fresh();
    await db.execute("UPDATE users SET identity_state = 'suspended' WHERE id = 'commerce-only'");
    await db.execute("UPDATE users SET identity_state = 'active' WHERE id = 'commerce-only'");
    assert.equal(await who(db, fourth), undefined, "a restored account signs in again");

    const fifth = await fresh();
    await db.execute("UPDATE users SET phone_number = '+2348000000398' WHERE id = 'commerce-only'");
    assert.equal(await who(db, fifth), undefined, "number change");

    const linked = await fresh(undefined, LINKED);
    await createPrivacyDeletionRequest(db, { userId: "linked", phoneNumber: LINKED });
    assert.equal(await who(db, linked), undefined, "a pending deletion blocks at once");
  } finally {
    await db.close();
  }
});

test("account erasure removes the owner's rows only, and expired rows are purged", async () => {
  const db = openTestDatabase();
  try {
    await seed(db);
    const mine = await signIn(db, COMMERCE_ONLY);
    const neighbour = await signIn(db, LINKED);
    const opened = await createPrivacyDeletionRequest(db, { userId: "commerce-only", phoneNumber: COMMERCE_ONLY });
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: "linked" }, requestId: opened.request.id, status: "completed",
      notes: "Synthetic erasure.", executionEnabled: true,
      uploadStorage: { put: async () => undefined, get: async () => Buffer.alloc(0), delete: async () => undefined } as unknown as UploadStorage,
    });
    assert.equal(completed.status, "completed", JSON.stringify(completed.fulfilmentAssessment));
    for (const table of ["commerce_web_challenges", "commerce_web_sessions"]) {
      assert.deepEqual(await db.query(`SELECT DISTINCT user_id FROM ${table}`), [{ user_id: "linked" }], table);
    }
    assert.equal(await who(db, mine), undefined);
    assert.equal(await who(db, neighbour), "linked");

    const later = new Date(Date.now() + 9 * 24 * 60 * minutes(1)).toISOString();
    await purgeExpiredCanonicalIdentityProofs(db, later);
    for (const table of ["commerce_web_challenges", "commerce_web_sessions"]) {
      assert.equal((await db.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`))?.count, 0, table);
    }
  } finally {
    await db.close();
  }
});

test("only one enabled Commerce route of this environment is accepted", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const commerce = channelRoute("commerce-primary");
    assert.deepEqual(await resolveOwnerRoute(db, [commerce, channelRoute("homes-primary", "homes", "neo-homes")], "test"), route);
    for (const routes of [[], [commerce, channelRoute("second")], [{ ...commerce, enabled: false }],
      [{ ...commerce, environment: "staging" }], [channelRoute("commerce-primary", "commerce", "not-a-tenant")]]) {
      assert.equal(await resolveOwnerRoute(db, routes, "test"), undefined);
    }
  } finally {
    await db.close();
  }
});

const env: RuntimeEnv = {
  APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5549/neo_test",
  PROCESS_ROLE: "web", RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
  AUTH_SESSION_SECRET: SECRET,
};

test("personal sale guidance omits the link outside the matching local test route", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const commerce = channelRoute("commerce-primary");
  const session = { delivery: mailbox().delivery, routes: [commerce] };
  const cases: [RuntimeEnv, ChannelRoute][] = [
    [env, channelRoute("another-route")],
    [env, channelRoute("commerce-primary", "commerce", "another-tenant")],
    [{ ...env, APP_URL: "https://example.invalid" }, commerce],
    [{ ...env, APP_ENV: "local" }, { ...commerce, environment: "local" }],
    [{ ...env, AUTH_SESSION_SECRET: undefined }, commerce],
    [{ ...env, MOCK_WHATSAPP_PROVIDER: false }, commerce],
  ];
  for (const [index, [config, incoming]] of cases.entries()) {
    const id = "sale-guidance-" + index;
    const result = await ingestWhatsAppWebhook(db, {
      ownerEntry: personalSaleEntry(db, config, { ...session, routes: [{ ...commerce, environment: config.APP_ENV }] }),
      verifiedEvent: { eventId: id, providerMessageId: id, fromPhoneNumber: "+234809000010" + index,
        messageType: "text", body: "I want to sell my iPhone 13 for ₦350k.", channelRoute: incoming, rawPayload: {} },
    });
    const reply = result.outboundMessage?.body ?? "";
    assert.match(reply, /prepare privately/, id);
    assert.doesNotMatch(reply, /https?:|\/sell/, id);
  }
});

async function serve(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}
const stop = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()));
const field = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)![1]!;
const cookiePair = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;

test("real HTTP sign-in, forged and cross-site posts, sign-out and unchanged other sessions", async () => {
  const db = openTestDatabase();
  const box = mailbox();
  let server: Server | undefined;
  try {
    await seed(db);
    server = createAppServer({ db, env, ownerSession: { delivery: box.delivery, routes: [channelRoute("commerce-primary")] } });
    const base = await serve(server);
    const post = (path: string, cookie: string, fields: Record<string, string> | string, headers: Record<string, string> = {}) =>
      fetch(base + path, {
        method: "POST", redirect: "manual", body: new URLSearchParams(fields).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded", cookie, ...headers },
      });

    const entry = await fetch(`${base}/sell`);
    assert.equal(entry.status, 200);
    assert.equal(entry.headers.get("cache-control"), "private, no-store");
    assert.match(entry.headers.get("set-cookie")!, /HttpOnly; Secure; SameSite=Lax; Path=\/sell/);
    const nonce = cookiePair(entry);
    const csrf = field(await entry.text(), "csrf");
    const start = { csrf, phoneNumber: COMMERCE_ONLY };

    assert.equal((await post("/sell/start", nonce, { phoneNumber: COMMERCE_ONLY })).status, 403, "no proof");
    assert.equal((await post("/sell/start", "", start)).status, 403, "no nonce cookie");
    assert.equal((await post("/sell/start", nonce, { ...start, extra: "1" })).status, 403, "unknown field");
    assert.equal((await post("/sell/start", nonce, `csrf=${csrf}&phoneNumber=1&phoneNumber=2`)).status, 403, "repeated field");
    assert.equal((await post("/sell/start", nonce, { ...start, phoneNumber: "1".repeat(9000) })).status, 403, "oversized");
    assert.equal((await post("/sell/start", nonce, start, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await post("/sell/start", nonce, start, { origin: "https://attacker.test" })).status, 403);
    assert.equal(box.sent.length, 0);

    const started = await post("/sell/start", nonce, start);
    const codeForm = await started.text();
    assert.equal(started.status, 200);
    const verify = { csrf: field(codeForm, "csrf"), challengeId: field(codeForm, "challengeId") };
    const failed = await post("/sell/verify", nonce, { ...verify, code: wrong(box.last()) });
    assert.equal(failed.status, 400);
    assert.equal(failed.headers.get("set-cookie"), null);
    const verified = await post("/sell/verify", nonce, { ...verify, code: box.last() });
    assert.equal(verified.status, 303);
    assert.equal(verified.headers.get("location"), "/sell");
    assert.match(verified.headers.get("set-cookie")!, /HttpOnly; Secure; SameSite=Lax; Path=\/sell; Max-Age=43200/);
    const session = cookiePair(verified);

    const signedIn = await (await fetch(`${base}/sell`, { headers: { cookie: session } })).text();
    assert.match(signedIn, /ending 0301/);
    assert.ok(!signedIn.includes("8000000301"));
    for (const seller of [false, true]) {
      assert.equal(await resolveNeoProgrammeSession(db, seller, session, SECRET), undefined, "not a Homes or seller session");
    }

    const homes = await createHomesMobileSession(db, { participantId: "linked-home", canonicalPhone: LINKED, platform: "web" });
    assert.match(await (await fetch(`${base}/sell`, { headers: { cookie: `homes_mobile_session=${homes.token}` } })).text(), /Sign in to sell/);
    assert.match(await (await fetch(`${base}/sell`, { headers: { cookie: `neo_owner_session=${homes.token}` } })).text(), /Sign in to sell/);

    assert.equal((await post("/sell/signout", session, { csrf })).status, 403, "another form's proof");
    const signOutProof = field(signedIn.slice(signedIn.indexOf('action="/sell/signout"')), "csrf");
    assert.equal((await post("/sell/signout", session, { csrf: signOutProof })).status, 303);
    assert.match(await (await fetch(`${base}/sell`, { headers: { cookie: session } })).text(), /Sign in to sell/);
    assert.ok(await resolveHomesMobileSession(db, { token: homes.token }), "the Homes session is untouched");
  } finally {
    if (server) await stop(server);
    await db.close();
  }
});

test("/sell exists only with a composition, in local or test, with mock WhatsApp and a secret", async () => {
  const db = openTestDatabase();
  const ownerSession = { delivery: mailbox().delivery, routes: [channelRoute("commerce-primary")] };
  try {
    await runMigrations(db);
    const open = async (settings: RuntimeEnv, context: Parameters<typeof webResponseForRequest>[5], path = "/sell") =>
      (await webResponseForRequest(db, settings, "GET", path, undefined, context))?.status;
    const absent = await open(env, {}, "/no-such-page");
    assert.equal(await open(env, { ownerSession }), 200);
    assert.equal(await open({ ...env, APP_ENV: "local" }, { ownerSession: { ...ownerSession, routes: [{ ...ownerSession.routes[0]!, environment: "local" }] } }), 200);
    assert.equal(await open(env, {}), absent, "no composition");
    assert.equal(await open({ ...env, MOCK_WHATSAPP_PROVIDER: false }, { ownerSession }), absent);
    assert.equal(await open({ ...env, AUTH_SESSION_SECRET: undefined }, { ownerSession }), absent);
    for (const APP_ENV of ["staging", "production"] as const) {
      const routes = [{ ...ownerSession.routes[0]!, environment: APP_ENV }];
      assert.equal(await open({ ...env, APP_ENV }, { ownerSession: { ...ownerSession, routes } }), absent, APP_ENV);
    }
    assert.equal(await open(env, { ownerSession }, "/sell/start"), absent, "a GET never decides");
  } finally {
    await db.close();
  }
});
