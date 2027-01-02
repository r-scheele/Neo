import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { isWhatsAppSignInReply, isWhatsAppSignInText, whatsAppSignInReply, type WhatsAppSignInSite } from "../src/commerce/whatsapp-sign-in";
import { createAppServer } from "../src/entry/dev-server";
import { stagingPersonalItems } from "../src/entry/staging-personal-items";
import { openDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import type { WhatsAppInboundWebhookEvent, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { insertFixtureUser } from "./canonical-participant-fixture";
import { testPostgresDatabaseUrl } from "../src/shared/db";

const phone = "+2348000000301";
const other = "+2348000000302";
const route = { routeId: "shop", tenantId: "neo", domain: "commerce", channel: "whatsapp", environment: "test", enabled: true,
  accountId: "1", addressId: "2" } as ChannelRoute;

async function setup(t: test.TestContext) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  await insertFixtureUser(db, "person", phone);
  await insertFixtureUser(db, "another", other);
  const env: RuntimeEnv = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: testPostgresDatabaseUrl(), PROCESS_ROLE: "web",
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    AUTH_SESSION_SECRET: randomUUID(),
  };
  const sent: unknown[] = [];
  const delivery = { deliver: async (message: unknown) => { sent.push(message); } };
  const whatsApp = { number: "+2348019000011" };
  const server = createAppServer({ db, env, ownerSession: { delivery, routes: [route], whatsApp },
    itemInterest: { delivery, routes: [route], whatsApp } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const site: WhatsAppSignInSite = { origin: env.APP_URL, routes: [route] };
  const message = (body: string, change: Partial<WhatsAppInboundWebhookEvent> = {}): WhatsAppInboundWebhookEvent => ({
    eventId: randomUUID(), providerMessageId: randomUUID(), fromPhoneNumber: phone, messageType: "text", rawPayload: {},
    channelRoute: route, body, ...change });
  const reply = (body: string, change: Partial<WhatsAppInboundWebhookEvent> = {}, environment = "test", now?: string) =>
    whatsAppSignInReply(db, { secret: env.AUTH_SESSION_SECRET!, environment, site, now, event: message(body, change) });
  return { db, env, base, sent, reply };
}

const fields = (html: string) => new URLSearchParams([...html.matchAll(/name="(state|csrf)" value="([^"]+)"/g)].map(m => [m[1]!, m[2]!]));
const cookieOf = (response: Response) => response.headers.get("set-cookie")?.split(";")[0] ?? "";

async function browser(base: string, env: RuntimeEnv, flow: "/sell" | "/interest", number = phone, held = "") {
  const post = (path: string, body: URLSearchParams, cookie: string, origin = env.APP_URL) =>
    fetch(base + path, { method: "POST", redirect: "manual", body, headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded" } });
  const entry = await fetch(base + flow);
  const nonce = cookieOf(entry);
  const form = fields(await entry.text());
  form.set(flow === "/sell" ? "phoneNumber" : "phone", number);
  const started = await post(flow === "/sell" ? "/sell/start" : "/interest", form, held ? `${nonce}; ${held}` : nonce);
  const html = await started.text();
  const request = /<code>Sign in to Neo: ([\w.-]+)<\/code>/.exec(html)?.[1]!;
  assert.ok(request, "expected the prefilled WhatsApp message");
  const id = request.split(".")[0]!;
  return { status: started.status, html, id, request, held: cookieOf(started), nonce, post, setCookie: started.headers.get("set-cookie") };
}

async function finish(base: string, env: RuntimeEnv, flow: "/sell" | "/interest", at: Awaited<ReturnType<typeof browser>>,
  link: string, change: { cookie?: string; origin?: string; csrf?: string } = {}) {
  const page = await fetch(base + flow + "/continue", { headers: { cookie: at.held } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("set-cookie"), null, "opening the link signs nobody in");
  const form = fields(await page.text());
  form.set("link", link);
  if (change.csrf) form.set("csrf", change.csrf);
  return at.post(flow + "/continue", form, change.cookie ?? at.held, change.origin ?? env.APP_URL);
}

const linkOf = (text: string) => text.slice(text.indexOf("#") + 1);

for (const [flow, table, sessionCookie] of [["/sell", "commerce_web_challenges", "neo_owner_session"],
  ["/interest", "item_interest_challenges", "neo_interest"]] as const) {
  test(`${flow}: one inbound reply, and the link works once, only in the browser that started`, async t => {
    const { db, env, base, sent, reply } = await setup(t);
    const mine = await browser(base, env, flow);
    assert.equal(mine.status, 200);
    assert.match(mine.html, /wa\.me\/2348019000011\?text=Sign%20in%20to%20Neo/);
    assert.match(mine.setCookie!, /HttpOnly; Secure; SameSite=Lax; Path=\/(sell|interest); Max-Age=600/);
    assert.equal(sent.length, 0, "starting sends nothing");
    const unknown = await browser(base, env, flow, "+2348000000399");
    assert.equal(unknown.html.replaceAll(unknown.request, mine.request), mine.html);

    const proof = `Sign in to Neo: ${mine.request}`;
    for (const refused of [reply(proof, { fromPhoneNumber: other }), reply(proof, { forwarded: true }),
      reply(proof, { channelRoute: { ...route, routeId: "else" } }), reply(proof, { channelRoute: { ...route, tenantId: "else" } }),
      reply(proof, {}, "staging"), reply(proof, { messageType: "image" }), reply(`${proof} now`), reply(`Sign in to Neo: ${randomUUID()}`),
      reply(`Sign in to Neo: ${unknown.request}`, { fromPhoneNumber: "+2348000000399" })]) assert.equal(await refused, undefined);
    const answers = await Promise.all([reply(proof), reply(proof)]);
    const answer = answers.find(Boolean)!;
    assert.equal(answers.filter(Boolean).length, 1, "a redelivered message gets no second link");
    assert.equal(answer.toPhoneNumber, phone);
    assert.ok(answer.text.includes(`${env.APP_URL}${flow}/continue#${mine.id}.`));
    const link = linkOf(answer.text);
    const stored = JSON.stringify(await db.query(`SELECT * FROM ${table}`));
    assert.ok(!stored.includes(link.split(".")[1]!));

    const outgoing = { toPhoneNumber: phone, messageType: "text" as const, body: answer.text,
      channelAddress: { businessAccountId: "1", phoneNumberId: "2", routeId: "shop" },
      commandContext: { commandId: answer.idempotencyKey, idempotencyKey: answer.idempotencyKey, attempt: 1, timeoutMs: 1000, traceId: "trace" } };
    const expected = { secret: env.AUTH_SESSION_SECRET!, origin: env.APP_URL, tenantId: "neo" };
    const passes = (change: object = {}, against: object = {}) => isWhatsAppSignInReply(db, { ...outgoing, ...change }, { ...expected, ...against });
    assert.equal(await passes(), true);
    const keyed = (value: string) => ({ ...outgoing.commandContext, commandId: value });
    for (const change of [{ toPhoneNumber: other }, { body: "Pay here" }, { body: `${answer.text} now` }, { body: `Hi ${answer.text}` },
      { body: answer.text.replace(env.APP_URL, "https://bad.invalid") }, { body: answer.text.replace(`${flow}/continue`, "/other") },
      { body: answer.text.slice(0, -43) + "A".repeat(43) }, { commandContext: keyed("something-else") }, { commandContext: undefined },
      { channelAddress: { ...outgoing.channelAddress, routeId: "else" } }, { deliveryFailureFallback: { messageType: "text", body: "x" } }]) {
      assert.equal(await passes(change), false, JSON.stringify(Object.keys(change)));
    }
    for (const against of [{ secret: "x" }, { origin: "https://bad.invalid" }, { tenantId: "else" }]) assert.equal(await passes({}, against), false);

    // A forwarded link: no cookie, or the cookie of a browser that started for someone else.
    const theirs = await browser(base, env, flow, other);
    const noCookie = await theirs.post(flow + "/continue", new URLSearchParams({ csrf: "x", link }), "");
    assert.equal(noCookie.status, 403);
    for (const refused of [await finish(base, env, flow, theirs, link),
      await finish(base, env, flow, mine, link, { origin: "https://bad.invalid" }),
      await finish(base, env, flow, mine, link, { csrf: "a".repeat(86) }),
      await finish(base, env, flow, mine, link, { cookie: mine.held.slice(0, -2) + "aa" }),
      await finish(base, env, flow, mine, `${mine.id}.wrong`)]) {
      assert.ok(refused.status >= 400);
      assert.ok(!(refused.headers.get("set-cookie") ?? "").includes(sessionCookie + "="));
    }
    const signed = await finish(base, env, flow, mine, link);
    assert.equal(signed.status, 303);
    assert.match(signed.headers.get("set-cookie")!, new RegExp(`^${sessionCookie}=[A-Za-z0-9_-]{43};`));
    assert.equal(signed.headers.get("location"), flow);
    assert.equal((await finish(base, env, flow, mine, link)).status, 400, "the link works once");
    assert.equal(await passes(), false, "a used link is not sent again");
    assert.equal(sent.length, 0, "no code is ever sent");
  });

  test(`${flow}: a draft survives 61 seconds without extending expiry or blocking reissue`, async t => {
    const { db, env, base, reply } = await setup(t);
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const mine = await browser(base, env, flow);
    const unused = await browser(base, env, flow, other);
    t.mock.timers.tick(61_000);
    const repeated = await browser(base, env, flow, phone, mine.held);
    assert.ok(repeated.request === mine.request);
    assert.equal(repeated.setCookie, null);
    assert.deepEqual(await db.query(`SELECT id FROM ${table}`), []);
    const issued = await reply(`Sign in to Neo: ${mine.request}`);
    assert.ok(issued);
    assert.equal((await finish(base, env, flow, mine, linkOf(issued.text))).status, 303);
    const cooling = await browser(base, env, flow, phone, mine.held);
    assert.ok(cooling.request === mine.request && !cooling.held);
    const changed = await browser(base, env, flow, other, mine.held);
    assert.ok(changed.id !== mine.id && changed.held);
    t.mock.timers.tick(61_000);
    const fresh = await browser(base, env, flow, phone, mine.held);
    assert.ok(fresh.id !== mine.id && fresh.held);
    assert.ok(await reply(`Sign in to Neo: ${fresh.request}`));
    t.mock.timers.tick(477_999);
    const before = await browser(base, env, flow, other, unused.held);
    assert.ok(before.request === unused.request);
    t.mock.timers.tick(1);
    const expired = await browser(base, env, flow, other, unused.held);
    assert.ok(expired.id !== unused.id && expired.held);
    assert.equal(await reply(`Sign in to Neo: ${unused.request}`, { fromPhoneNumber: other }), undefined);
    assert.ok(await reply(`Sign in to Neo: ${expired.request}`, { fromPhoneNumber: other }));
  });

  test(`${flow}: concurrent browser starts never consume quota or replace an issued link`, async t => {
    const { db, env, base, reply, sent } = await setup(t);
    const mine = await browser(base, env, flow);
    const strangers = await Promise.all(Array.from({ length: 6 }, () => browser(base, env, flow)));
    assert.deepEqual(strangers.map(x => x.status), Array(6).fill(200));
    assert.deepEqual(await db.query(`SELECT id FROM ${table}`), []);
    assert.equal(sent.length, 0);
    const body = `Sign in to Neo: ${mine.request}`;
    assert.equal(await reply(body, {}, "test", new Date(Date.now() + 600_000).toISOString()), undefined);
    assert.equal(await reply(body.replace(mine.id, randomUUID())), undefined);
    const answer = await reply(body);
    assert.ok(answer);
    const otherBrowser = await browser(base, env, flow);
    assert.equal(otherBrowser.status, 200);
    assert.equal(await reply(`Sign in to Neo: ${otherBrowser.request}`), undefined);
    const link = linkOf(answer.text);
    assert.equal((await finish(base, env, flow, otherBrowser, link)).status, 400);
    assert.equal((await finish(base, env, flow, mine, link)).status, 303);
  });

  test(`${flow}: an expired or replaced sign-in does not finish, and a second press keeps the first message working`, async t => {
    const { db, env, base, reply } = await setup(t);
    const mine = await browser(base, env, flow);
    const entry = await fetch(base + flow);
    const form = fields(await entry.text());
    form.set(flow === "/sell" ? "phoneNumber" : "phone", phone);
    const again = await mine.post(flow === "/sell" ? "/sell/start" : "/interest", form, `${cookieOf(entry)}; ${mine.held}`);
    assert.ok((await again.text()).includes(mine.request));

    const link = linkOf((await reply(`Sign in to Neo: ${mine.request}`))!.text);
    await db.execute(`UPDATE ${table} SET expires_at = now() - interval '1 second' WHERE id = $1`, [mine.id]);
    assert.equal((await finish(base, env, flow, mine, link)).status, 400);

    await db.execute(`UPDATE ${table} SET created_at = now() - interval '2 minutes'`);
    const older = await browser(base, env, flow);
    const newest = await browser(base, env, flow);
    const issued = await reply(`Sign in to Neo: ${newest.request}`);
    assert.ok(issued);
    const later = new Date(Date.now() + 61_000).toISOString();
    assert.equal(await reply(`Sign in to Neo: ${older.request}`, {}, "test", later), undefined);
    assert.equal(await reply(`Sign in to Neo: ${newest.request}`, {}, "test", later), undefined);
    await db.execute(`UPDATE ${table} SET created_at = now() - interval '2 minutes'`);
    const replacement = await browser(base, env, flow);
    const next = await reply(`Sign in to Neo: ${replacement.request}`);
    assert.ok(next);
    assert.equal((await finish(base, env, flow, newest, linkOf(issued.text))).status, 400);
    assert.equal((await finish(base, env, flow, replacement, linkOf(next.text))).status, 303);
  });
}

test("seller and buyer share the cooldown and five-issue budget only on matching inbound", async t => {
  const { db, env, base, reply } = await setup(t);
  const request = async (flow: "/sell" | "/interest") => `Sign in to Neo: ${(await browser(base, env, flow)).request}`;
  const first = await Promise.all([request("/sell"), request("/interest")]);
  const replies = await Promise.all(first.map(body => reply(body)));
  assert.equal(replies.filter(Boolean).length, 1);
  for (let i = 1; i <= 5; i++) {
    for (const table of ["commerce_web_challenges", "item_interest_challenges"]) {
      await db.execute(`UPDATE ${table} SET created_at = created_at - interval '61 seconds'`);
    }
    const body = await request(i % 2 ? "/interest" : "/sell");
    assert.equal(!!await reply(body), i < 5, "only five actual issues within 15 minutes");
  }
  const rows = await db.query("SELECT id FROM commerce_web_challenges UNION ALL SELECT id FROM item_interest_challenges");
  assert.equal(rows.length, 5);
});

test("where WhatsApp confirms sign-in, no typed code is accepted", async t => {
  const { env, base } = await setup(t);
  const mine = await browser(base, env, "/sell");
  assert.equal((await mine.post("/sell/verify", new URLSearchParams({ challengeId: mine.id, code: "123456" }), mine.nonce)).status, 404);
});

test("the sign-in namespace covers malformed attempts and nothing else", () => {
  assert.equal(isWhatsAppSignInText("  SIGN IN TO NEO : nonsense"), true);
  for (const body of ["sign in", "how do I sign in to neo?", undefined]) assert.equal(isWhatsAppSignInText(body), false);
});

test("open staging never sends a template for a browser request, and restricted staging keeps its code", async () => {
  const messages: unknown[] = [];
  const provider = { name: "meta", sendMessage: async (message: unknown) => { messages.push(message); return { providerMessageId: "x" }; } } as unknown as WhatsAppProvider;
  const base = { APP_ENV: "staging", APP_URL: "https://staging.example.invalid", STAGING_PERSONAL_ITEMS_ENABLED: true,
    STAGING_OWNER_AUTH_TEMPLATE: "owner_auth:en", MOCK_UPLOAD_PROVIDER: true, STAGING_ALLOWED_RECIPIENT_PHONES: [phone] };
  const compose = (change: Record<string, unknown>) => stagingPersonalItems({ env: { ...base, ...change } as RuntimeEnv,
    routes: [{ ...route, environment: "staging" }], providers: new Map([["shop", provider]]), onDeliveryFailure: () => {} });

  assert.equal(compose({ STAGING_OPEN_ACCESS_ENABLED: true }), undefined, "no public number, no sign-in");
  const open = compose({ STAGING_OPEN_ACCESS_ENABLED: true, PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348019000011" })!;
  assert.ok(open.ownerSession.whatsApp && open.itemInterest.whatsApp && open.whatsAppSignIn);
  await open.ownerSession.delivery.deliver({ phoneNumber: phone, code: "123456" });
  await open.itemInterest.delivery.deliver({ phoneNumber: phone, code: "123456" });
  assert.equal(messages.length, 0);

  const restricted = compose({ STAGING_OPEN_ACCESS_ENABLED: false, PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348019000011" })!;
  assert.equal(restricted.whatsAppSignIn, undefined);
  assert.equal(restricted.ownerSession.whatsApp, undefined);
  await restricted.ownerSession.delivery.deliver({ phoneNumber: phone, code: "123456" });
  assert.equal(messages.length, 1);
});
