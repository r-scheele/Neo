import "./support/block-network";
import { itemInterestIntent, itemInterestReply } from "../../../whatsapp/neo-commerce/src/item-interest-turn";
import { alertRoute } from "./neo-demand-receipt-fixture";
import type { WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createAppServer } from "../src/entry/dev-server";
import { webResponseForRequest } from "../src/entry/web";
import { interestResponse, type InterestSite } from "../src/entry/item-interest";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { approvePersonalItem } from "./personal-approval-fixture";
import { insertFixtureUser } from "./canonical-participant-fixture";

const alias = "a".repeat(32);
const path = "/interest?alias=" + alias + "&version=1";
const buyerPhone = "+2348000000301";
const ownerPhone = "+2348000000302";
async function setup(t: test.TestContext) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  await insertFixtureUser(db, "buyer", buyerPhone);
  await insertFixtureUser(db, "owner", ownerPhone);
  const facts = { name: "iPhone 13", priceKobo: 35000000, quantity: 1, condition: "used", area: "Tanke",
    faults: [], acceptsOffers: true, fulfilment: "pickup", durationDays: 7 };
  await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,web_facts,expires_at)
    VALUES ('listing','owner','published',$1,$1,clock_timestamp()+interval '1 day')`, [JSON.stringify(facts)]);
  await approvePersonalItem(db, "listing", facts, "neo", 1);
  const env: RuntimeEnv = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: testPostgresDatabaseUrl(), PROCESS_ROLE: "web",
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    AUTH_SESSION_SECRET: randomUUID(),
  };
  const codes = new Map<string, string>();
  let current = true;
  const itemInterest: InterestSite = {
    routes: [{ routeId: "shop", tenantId: "neo", domain: "commerce", channel: "whatsapp", environment: "test", enabled: true } as ChannelRoute],
    delivery: { deliver: async message => { codes.set(message.phoneNumber, message.code); } },
    mock: { verify: async (_, code) => code === "123456" },
    links: {
      lookupPublicReference: async (_, tenant, key) => tenant === "neo" && key === alias ? "listing" : undefined,
      resolvePublicItem: async (_, tenant, key, version) => current && tenant === "neo" && key === alias && version === 1
        ? { reference: "listing", version } : undefined,
    },
  };
  const server = createAppServer({ db, env, itemInterest });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  return { db, env, base, codes, itemInterest, revoke: () => { current = false; } };
}

test("interest is mock-only, rejects forged forms and checks the link again on confirm", async t => {
  const { base, db, env, codes, itemInterest, revoke } = await setup(t);
  const absent = await webResponseForRequest(db, env, "GET", "/interest");
  for (const value of [{ ...env, MOCK_WHATSAPP_PROVIDER: false }, { ...env, APP_ENV: "production" as const }, { ...env, APP_ENV: "staging" as const }]) {
    assert.equal((await webResponseForRequest(db, value, "GET", "/interest", undefined, { itemInterest }))?.status, absent?.status);
  }
  assert.equal((await webResponseForRequest(db, env, "GET", "/interest/find-another", undefined, { itemInterest }))?.status, absent?.status);
  const url = base + "/interest";
  const entry = await fetch(base + path);
  assert.equal(entry.headers.get("cache-control"), "private, no-store");
  let cookie = entry.headers.get("set-cookie")!.split(";")[0];
  const fields = async (res: Response, index = 0) => {
    const html = (await res.text()).split("<form ")[index + 1].split("</form>")[0];
    return new URLSearchParams([...html.matchAll(/name="(state|csrf)" value="([^"]+)"/g)].map(m => [m[1], m[2]]));
  };
  const post = (form: URLSearchParams, origin = env.APP_URL!, contentType = "application/x-www-form-urlencoded") =>
    fetch(url, { method: "POST", redirect: "manual", body: form, headers: { cookie, origin, "content-type": contentType } });
  const start = await fields(entry);
  start.set("phone", buyerPhone);
  assert.equal((await post(start, "https://example.invalid")).status, 404);
  assert.equal((await post(start, env.APP_URL, "text/plain")).status, 404);
  const duplicate = new URLSearchParams(start);
  duplicate.append("phone", ownerPhone);
  assert.equal((await post(duplicate)).status, 404);
  assert.equal(codes.size, 0);
  const auth = await fields(await post(start));
  auth.set("code", codes.get(buyerPhone)!);
  const verified = await post(auth);
  assert.equal(verified.status, 303);
  assert.equal(verified.headers.get("location"), path);
  assert.match(verified.headers.get("set-cookie")!, /HttpOnly; Secure; SameSite=Lax; Path=\/interest;/);
  cookie = verified.headers.get("set-cookie")!.split(";")[0];
  const listing = await fetch(base + path, { headers: { cookie } });
  const ask = await fields(listing);
  const altered = new URLSearchParams(ask);
  altered.set("state", altered.get("state") + "A");
  assert.equal((await post(altered)).status, 404);
  const confirm = await fields(await post(ask));
  revoke();
  assert.equal((await post(confirm)).status, 404);
  assert.deepEqual(await db.query("SELECT * FROM item_interests"), []);
  assert.deepEqual(await db.query("SELECT * FROM outbox_commands"), []);
});

test("two people review a price and independently approve, reveal and revoke contacts", {
  skip: !process.env.NEO_BROWSER_FIXTURE_EVIDENCE && "Set NEO_BROWSER_FIXTURE_EVIDENCE for local Chromium",
}, async t => {
  const { chromium } = await import("@playwright/test");
  const { base, db, codes } = await setup(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const dir = process.env.NEO_BROWSER_FIXTURE_EVIDENCE! + "/interest";
  await mkdir(dir, { recursive: true });
  const buyer = await browser.newPage();
  const owner = await browser.newPage();
  for (const page of [buyer, owner]) {
    page.setDefaultTimeout(5000);
    await page.route("**/*", route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
  }
  const click = (page: typeof buyer, name: string) => page.getByRole("button", { name, exact: true }).click();
  async function capture(page: typeof buyer, state: string) {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
      await page.screenshot({ path: dir + "/" + state + "-" + width + ".png", fullPage: true });
    }
  }
  async function login(page: typeof buyer, phone: string, target: string) {
    await page.goto(base + target);
    await page.getByLabel("WhatsApp number").fill(phone);
    await click(page, "Get a code");
    await page.getByLabel("6-digit code").fill(codes.get(phone)!);
    await click(page, "Sign in");
  }
  await login(buyer, buyerPhone, path);
  await capture(buyer, "offer");
  await buyer.getByLabel("Offer in naira").fill("320000.25");
  await click(buyer, "Make an offer");
  await buyer.getByText("Proposed price · ₦320,000.25").waitFor();
  await capture(buyer, "review");
  assert.deepEqual(await db.query("SELECT * FROM item_interests"), []);
  await click(buyer, "Confirm");
  await login(owner, ownerPhone, "/interest");
  await capture(owner, "inbox");
  // A page of unavailable conversations must not hide the live one.
  for (let i = 0; i < 20; i++) {
    const visitor = "visitor-" + i;
    await insertFixtureUser(db, visitor, "+23480000004" + String(i).padStart(2, "0"));
    const exchange = randomUUID();
    await db.execute(`INSERT INTO item_interests(id,tenant_id,buyer_id,owner_id,reference,listing_version,revision,state,expires_at)
      VALUES ($1,'neo',$2,'owner','listing',2,1,'pending',clock_timestamp()+interval '1 day')`, [exchange, visitor]);
    await db.execute("INSERT INTO item_proposals(exchange_id,revision,sender_id,recipient_id) VALUES ($1,1,$2,'owner')", [exchange, visitor]);
  }
  await owner.reload();
  await owner.getByText("No current conversations on this page.").waitFor();
  await capture(owner, "empty");
  await owner.getByRole("link", { name: "Next" }).click();
  await owner.getByRole("link", { name: /iPhone/ }).click();
  const detail = owner.url();
  assert.equal((await fetch(detail)).status, 404);
  await capture(owner, "reply");
  await owner.getByLabel("Offer in naira").fill("330000");
  await click(owner, "Counteroffer");
  await owner.getByText("Proposed price · ₦330,000.00").waitFor();
  await capture(owner, "counter");
  await click(owner, "Confirm");
  await buyer.goto(detail);
  await click(buyer, "Agree to discuss");
  await buyer.getByText("Proposed price · ₦330,000.00").waitFor();
  await click(buyer, "Confirm");
  assert.deepEqual(await db.query("SELECT * FROM item_contact_permissions"), []);
  for (const page of [buyer, owner]) {
    await page.goto(detail);
    await page.getByText("Verify a contact", { exact: true }).click();
    await page.getByLabel("Contact number").fill(page === buyer ? "+2348090000001" : "+2348090000002");
    await page.getByLabel("Test code").fill("123456");
    await click(page, "Verify contact");
  }
  for (const page of [buyer, owner]) {
    await page.goto(detail);
    await click(page, "Share contact details");
    assert.ok(!(await page.content()).includes(page === buyer ? "+2348090000002" : "+2348090000001"));
    if (page === buyer) await capture(page, "consent");
    await click(page, "Confirm");
    assert.ok(!(await page.content()).includes("+234809"));
    if (page === buyer) {
      await page.goto(detail);
      assert.ok(!(await page.content()).includes("+234809"));
    }
  }
  await buyer.goto(detail);
  await buyer.getByText("Approved contact · +2348090000002").waitFor();
  await capture(buyer, "mutual");
  await click(buyer, "Revoke contact access");
  await click(buyer, "Confirm");
  for (const page of [buyer, owner]) {
    await page.goto(detail);
    assert.ok(!(await page.content()).includes("+234809"));
  }
  await db.execute("UPDATE neo_personal_items SET state='sold' WHERE reference='listing'");
  await owner.goto(detail);
  assert.doesNotMatch(await owner.content(), /iPhone|320,000|234809/);
  await capture(owner, "unavailable");
  await click(owner, "Report privately");
  await click(owner, "Confirm");
  assert.equal((await db.query("SELECT * FROM item_reports")).length, 1);
  await owner.goto(detail);
  await click(owner, "Block this person");
  await click(owner, "Confirm");
  assert.equal((await db.query("SELECT * FROM item_blocks")).length, 1);
  await buyer.goto(base + "/interest");
  await click(buyer, "Sign out");
  assert.equal((await buyer.goto(detail))?.status(), 404);
  assert.deepEqual(await db.query("SELECT * FROM orders"), []);
  assert.deepEqual(await db.query("SELECT * FROM outbox_commands"), []);
});

test("only the fixed signed Find another handoff changes the inbox return", async t => {
  const { base, db, env, itemInterest, codes } = await setup(t);
  const url = base + "/interest";
  const start = (query: string, findAnother?: true) => interestResponse(db, env, "GET", new URLSearchParams(query),
    itemInterest, { body: "" }, (_, body) => body, env.APP_URL!, findAnother);
  const fields = (html: string) => new URLSearchParams(
    [...html.matchAll(/name="(state|csrf)" value="([^"]+)"/g)].map(m => [m[1], m[2]]));
  assert.equal((await start("query=shoes", true))?.status, 404);
  assert.equal((await start("findAnother=true"))?.status, 404);
  for (const [phone, findAnother] of [[buyerPhone, true], [ownerPhone, undefined]] as const) {
    const entry = (await start("", findAnother))!;
    const headers = { origin: env.APP_URL!, cookie: entry.headers["Set-Cookie"].split(";")[0] };
    const post = (body: URLSearchParams) => fetch(url, { method: "POST", redirect: "manual", headers, body });
    const login = fields(String(entry.body));
    login.set("phone", phone);
    const challenge = fields(await (await post(login)).text());
    challenge.set("code", codes.get(phone)!);
    const forged = new URLSearchParams(challenge);
    const state = JSON.parse(Buffer.from(forged.get("state")!, "base64url").toString());
    assert.equal(state.findAnother, findAnother);
    assert.equal(state.target, undefined);
    forged.set("state", Buffer.from(JSON.stringify({ ...state, findAnother: !findAnother })).toString("base64url"));
    assert.equal((await post(forged)).status, 404);
    const extra = new URLSearchParams(challenge);
    extra.set("returnTo", "https://example.invalid");
    assert.equal((await post(extra)).status, 404);
    const verified = await post(challenge);
    assert.equal(verified.status, 303);
    assert.equal(verified.headers.get("location"), findAnother ? "/interest/find-another" : "/interest");
  }
});

function assertPrivateReply(response: string, base: string) {
  const checked = response.replace(/\S+/g, word => word.startsWith(base + "/") ? word.slice(base.length) : word);
  assert.doesNotMatch(checked, /330|340|234800|token|conversation=/);
}

test("private replies ignore only the test origin, including port 33067", () => {
  const base = "http://127.0.0.1:33067";
  const reply = "Sign in: " + base + "/interest";
  assertPrivateReply(reply, base);
  for (const leak of ["330k " + reply, reply + " 340k", reply + "/234800", reply + "?token=x",
    reply + "?conversation=x", reply + "?next=" + base + "/interest", base + ".invalid/interest",
    "http://127.0.0.1:34000/interest"]) {
    assert.throws(() => assertPrivateReply(leak, base), assert.AssertionError);
  }
});

test("WhatsApp opens only the bound private review, with no offer or permission in chat", async t => {
  const { db, base } = await setup(t);
  const route = { ...alertRoute, routeId: "shop" };
  const site = { origin: base, tenantId: "neo", routeId: "shop" };
  const event: WhatsAppInboundWebhookEvent = {
    eventId: randomUUID(), providerMessageId: randomUUID(), fromPhoneNumber: buyerPhone, messageType: "text",
    rawPayload: {}, channelRoute: route, body: "Can the owner accept 330k?",
  };
  const reply = (change: Partial<WhatsAppInboundWebhookEvent>, actor = "buyer", target = site) =>
    db.transaction(tx => itemInterestReply(tx, { ...event, ...change }, actor, new Date().toISOString(), target));
  for (const body of ["How much be the last price?", "my offers", "ask to connect", "make an offer", "counteroffer 340k", "decline offer",
    "withdraw permission", "block buyer", "block owner", "share contact details", "report this listing", event.body]) {
    assert.ok(itemInterestIntent({ ...event, body }), String(body));
    const response = await reply({ body });
    assertPrivateReply(response, base);
    assert.match(response, /private|listing/i);
  }
  for (const body of ["yes", "stop", "decline", "block", "accept job offer", "find a flat", "offer delivery"]) {
    assert.equal(itemInterestIntent({ ...event, body }), false, body);
  }
  const listed = await reply({ body: event.body + " " + base + "/i/" + alias + "/v/1" });
  assert.ok(listed.includes(base + path));
  assert.match(await (await fetch(base + path)).text(), /Sign in to connect/);
  const owner = await reply({ body: "counteroffer 340k", fromPhoneNumber: ownerPhone }, "owner");
  assert.ok(owner.includes(base + "/interest"));
  for (const denied of [await reply({}, "owner"), await reply({ forwarded: true }), await reply({ channelRoute: undefined }),
    await reply({ channelRoute: { ...route, enabled: false } }), await reply({}, "buyer", { ...site, tenantId: "wrong" }),
    await reply({}, "buyer", { ...site, origin: "https://bad.invalid/path" }),
    await itemInterestReply(db, event, "buyer", new Date().toISOString())]) assert.doesNotMatch(denied, /https?:/);
  assert.deepEqual(await db.query("SELECT * FROM item_interests"), []);
  assert.deepEqual(await db.query("SELECT * FROM item_contact_permissions"), []);
});

test("staging private review checks the recipient at start, verification and every session use", async t => {
  const { db, env, codes, itemInterest } = await setup(t);
  const origin = "https://staging.example.invalid";
  const staging = { ...env, APP_URL: origin, APP_ENV: "staging" as const, STAGING_PERSONAL_ITEMS_ENABLED: true,
    MOCK_WHATSAPP_PROVIDER: false, STAGING_OPEN_ACCESS_ENABLED: false };
  let allowed = true;
  const site: InterestSite = { ...itemInterest, mock: undefined, staging: { allows: phone => allowed && phone === buyerPhone },
    routes: itemInterest.routes.map(route => ({ ...route, environment: "staging" })) };
  const get = (config = staging, configSite = site, cookie = "") => interestResponse(db, config, "GET",
    new URLSearchParams(), configSite, { body: "", cookie }, (_, html) => html, origin);
  for (const config of [{ ...staging, STAGING_PERSONAL_ITEMS_ENABLED: false },
    { ...staging, MOCK_WHATSAPP_PROVIDER: true }, { ...staging, APP_URL: "http://staging.example.invalid" }]) assert.equal(await get(config), undefined);
  assert.equal((await get({ ...staging, STAGING_OPEN_ACCESS_ENABLED: true }))?.status, 200);
  assert.equal(await get(staging, { ...site, mock: itemInterest.mock }), undefined);
  assert.equal(await get(staging, { ...site, staging: undefined }), undefined);
  const entry = (await get())!;
  assert.equal(entry.status, 200);
  const cookie = entry.headers["Set-Cookie"].split(";")[0];
  const post = (html: string, field: string, value: string) => {
    const fields = new URLSearchParams([...html.matchAll(/name="(state|csrf)" value="([^"]+)"/g)].map(m => [m[1], m[2]]));
    fields.set(field, value);
    return interestResponse(db, staging, "POST", new URLSearchParams(), site,
      { body: fields.toString(), cookie, origin, contentType: "application/x-www-form-urlencoded" }, (_, body) => body, origin);
  };
  assert.equal((await post(String(entry.body), "phone", ownerPhone))?.status, 200);
  assert.equal(codes.size, 0);
  const challenge = (await post(String(entry.body), "phone", buyerPhone))!;
  assert.equal((await post(String(entry.body), "phone", buyerPhone))?.status, 200);
  assert.equal(codes.size, 1);
  const verify = () => post(String(challenge.body), "code", codes.get(buyerPhone)!);
  allowed = false;
  assert.equal((await verify())?.status, 404);
  assert.deepEqual(await db.query("SELECT id FROM item_interest_sessions"), []);
  allowed = true;
  const signed = (await verify())!;
  assert.equal(signed.status, 303);
  const session = signed.headers["Set-Cookie"].split(";")[0];
  assert.match(String((await get(staging, site, session))?.body), /Your conversations/);
  allowed = false;
  assert.equal((await get(staging, site, session))?.status, 404);
});
