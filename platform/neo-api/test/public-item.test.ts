import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { confirmationWebHandoffStore } from "../src/shared/platform/web-handoff-store";
import { issueScopedWebHandoff } from "../src/shared/presentation/web-handoff";
import { personalItemSubmissionDigest, confirmPersonalItem, readPersonalItem, reviewPersonalItem, savePersonalItemDraft,
  type PersonalItemFacts } from "../src/commerce/personal-items";
import { webResponseForRequest } from "../src/entry/web";
import { lookupPublicReference, publicItemLink, resolvePublicItem, purgeClosedItemLinks } from "../src/commerce/public-item";
import { createPrivacyDeletionRequest } from "../src/shared/privacy";
import type { RuntimeEnv } from "../src/shared/env";
import { approvePersonalItem } from "./personal-approval-fixture";
const actor = (phone: string) => canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "shop" }, phone)!;
const alice = actor("+2348011112222");
const site = { tenantId: "neo", origin: "http://127.0.0.1:5968" };
const env = { APP_ENV: "test", APP_URL: site.origin } as RuntimeEnv;
const facts: PersonalItemFacts = {
  name: "iPhone 13", model: "iPhone 13", storageGB: 128, batteryHealthPercent: 86, variant: "Blue", condition: "used", faults: ["Scratched back"],
  description: "Contact +2348011112222 at 5 Private Road", area: "Tanke", priceKobo: 35000000, quantity: 1,
  acceptsOffers: false, fulfilment: "pickup", durationDays: 7,
};

async function setup(t: test.TestContext) {
  const schema = "neo_test_" + randomUUID().replaceAll("-", "");
  const connect = (dropSchemaOnClose = false) => openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose });
  const db = connect(true);
  t.after(() => db.close());
  await runMigrations(db);
  return { db, connect };
}

// Mock the separate web publisher. Never derive public fields from the private draft.
async function webSubmission(db: AppDatabase, reference: string, fields: PersonalItemFacts, action = "publish") {
  const viewer = (await resolveCanonicalParticipant(db, alice))!;
  const current = await readPersonalItem(db, alice, reference);
  // Staff approval of these facts is covered by personal-web-review.test.ts.
  await approvePersonalItem(db, reference, fields);
  const receipt = await issueScopedWebHandoff({
    store: confirmationWebHandoffStore(db, alice.tenantId),
    claims: {
      route: "web.personal_item", purpose: "commerce.personal_item." + action, actorId: viewer.userId,
      subjectId: reference, subjectVersion: String(current.version), goalId: personalItemSubmissionDigest(fields),
      issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
  });
  return { receipt, facts: fields };
}

async function listing(db: AppDatabase, allowStatus = false) {
  const { reference } = await savePersonalItemDraft(db, alice, { name: "Private chat" });
  const act = async (action: Parameters<typeof reviewPersonalItem>[3]) => {
    const submission = action === "publish" || action === "price"
      ? { ...await webSubmission(db, reference, { ...facts, priceKobo: action === "price" ? 32000005 : facts.priceKobo }, action), allowStatus }
      : undefined;
    const { review } = await reviewPersonalItem(db, alice, reference, action, submission);
    return confirmPersonalItem(db, alice, reference, review.token);
  };
  assert.equal(await db.queryOne("SELECT alias FROM personal_item_links WHERE reference=$1", [reference]), undefined);
  const { version } = await act("publish");
  const { alias } = (await db.queryOne<{ alias: string }>("SELECT alias FROM personal_item_links WHERE reference=$1", [reference]))!;
  const path = "/i/" + alias;
  const get = async (url = path, tenantId = "neo") =>
    (await webResponseForRequest(db, env, "GET", url, "", { publicItems: { ...site, tenantId } }))!;
  return { reference, alias, path, version, act, get };
}

test("only confirmed, current, approved versions resolve, without owner or draft information", async t => {
  const { db, connect } = await setup(t);
  const { reference, alias, path, version, act, get } = await listing(db);
  const link = publicItemLink(site)!;
  assert.equal(publicItemLink({ ...site, origin: "https://example.org" }), undefined);
  assert.equal(await webResponseForRequest(db, env, "GET", path), undefined);
  assert.equal(await webResponseForRequest(db, { ...env, APP_ENV: "production" }, "GET", path, "", { publicItems: site }), undefined);
  const url = await db.transaction(tx => link(tx, reference, version));
  assert.equal(url, site.origin + path + "/v/" + version);
  assert.deepEqual(await db.transaction(tx => resolvePublicItem(tx, "neo", alias, version)), { reference, version });
  const page = await get(url);
  assert.equal(page.status, 200);
  assert.match(String(page.body), /₦350,000.00/);
  assert.match(String(page.body), /Scratched back/);
  assert.doesNotMatch(String(page.body), /Private|234801|Road/);
  assert.ok(!String(page.body).includes(reference));
  assert.match(page.headers!["Cache-Control"]!, /no-store/);
  assert.equal(page.headers!["Referrer-Policy"], "no-referrer");
  const missing = await get("/i/unknown");
  assert.equal(missing.status, 404);
  assert.deepEqual(await get(path + "?tenant=neo", "other"), missing);
  for (const suffix of ["/v/0", "/v/01", "/v/-2", "/v/1.2", "/"]) assert.deepEqual(await get(path + suffix), missing);
  const peer = connect();
  t.after(() => peer.close());
  await peer.transaction(async tx => {
    await tx.queryOne("SELECT id FROM users WHERE phone_number=$1 FOR UPDATE", [alice.phoneNumber]);
    assert.equal((await get()).status, 503);
  });
  await act("price");
  assert.equal(await db.transaction(tx => link(tx, reference, version)), undefined);
  assert.equal(await db.transaction(tx => resolvePublicItem(tx, "neo", alias, version)), undefined);
  assert.match(String((await get(url)).body), /listing has changed/);
  assert.doesNotMatch(String((await get(url)).body), /₦|iPhone/);
  assert.match(String((await get()).body), /₦320,000.05/);
  await act("pause");
  assert.deepEqual(await get(), missing);
  await act("resume");
  assert.equal((await get()).status, 200);
  await act("withdraw");
  assert.deepEqual(await get(), missing);
});

test("Ask to connect requires the same site, tenant, enabled sign-in and current version", async t => {
  const { db } = await setup(t);
  const item = await listing(db, true);
  const config = { ...env, MOCK_WHATSAPP_PROVIDER: true, AUTH_SESSION_SECRET: randomUUID() };
  const route = { routeId: "shop", tenantId: site.tenantId, domain: "commerce", channel: "whatsapp",
    environment: "test", enabled: true } as import("../src/shared/platform/channel-routing").ChannelRoute;
  const interest = { routes: [route], delivery: { deliver: async () => assert.fail("GET sent a code") },
    links: { lookupPublicReference, resolvePublicItem } };
  const read = async (itemInterest: import("../src/entry/item-interest").InterestSite | undefined, runtime = config, path = item.path) => {
    const response = await webResponseForRequest(db, runtime, "GET", path, "", { publicItems: site, itemInterest });
    assert.equal(response?.status, 200);
    return String(response?.body);
  };
  assert.ok((await read(interest)).includes(`href="/interest?alias=${item.alias}&amp;version=${item.version}">Ask to connect`));
  for (const hidden of [undefined, { ...interest, links: undefined }, { ...interest, routes: [{ ...route, tenantId: "other" }] },
    { ...interest, routes: [{ ...route, enabled: false }] }, { ...interest, routes: [route, route] }]) {
    assert.doesNotMatch(await read(hidden), /Ask to connect/);
  }
  assert.doesNotMatch(await read(interest, { ...config, MOCK_WHATSAPP_PROVIDER: false }), /Ask to connect/);
  assert.doesNotMatch(await read(interest, { ...config, APP_URL: "http://localhost:9999" }), /Ask to connect/);
  await item.act("price");
  assert.doesNotMatch(await read(interest, config, item.path + "/v/" + item.version), /Ask to connect/);
  await item.act("sold");
  assert.doesNotMatch(await read(interest), /Ask to connect/);
  assert.match(await read(interest), /href="\/interest\/find-another">Find another/);
  assert.doesNotMatch(await read(undefined), /Find another/);
  assert.equal(await webResponseForRequest(db, config, "GET", "/interest/find-another?alias=" + item.alias,
    "", { publicItems: site, itemInterest: interest }), undefined);
});

test("status needs explicit permission, expires and never discloses the old offer", async t => {
  const { db } = await setup(t);
  const hidden = await listing(db);
  await hidden.act("sold");
  assert.equal((await hidden.get()).status, 404);
  const sold = await listing(db, true);
  await sold.act("sold");
  const body = String((await sold.get()).body);
  assert.match(body, /has sold/);
  assert.doesNotMatch(body, /₦|Tanke|iPhone/);
  const expired = await listing(db, true);
  await db.execute("UPDATE neo_personal_items SET expires_at=now()-interval '1 hour' WHERE reference=$1", [expired.reference]);
  assert.match(String((await expired.get()).body), /has expired/);
  await db.execute("UPDATE personal_item_links SET sold_at=now()-interval '8 days' WHERE alias=$1", [sold.alias]);
  assert.equal((await sold.get()).status, 404);
  await purgeClosedItemLinks(db);
  assert.equal(await db.queryOne("SELECT 1 FROM personal_item_links WHERE alias=$1", [sold.alias]), undefined);
  await db.execute("UPDATE personal_web_reviews SET decision='revoked'");
  assert.equal((await expired.get()).status, 404);
});

test("pending erasure immediately revokes the URL and deleting the submission removes it", async t => {
  const { db } = await setup(t);
  const item = await listing(db);
  const user = (await resolveCanonicalParticipant(db, alice))!;
  await createPrivacyDeletionRequest(db, { userId: user.userId, phoneNumber: user.canonicalPhone });
  assert.equal((await item.get()).status, 404);
  assert.equal(await db.queryOne("SELECT 1 FROM personal_item_links WHERE revoked_at IS NULL"), undefined);
  await db.execute("DELETE FROM personal_web_submissions WHERE user_id=$1", [user.userId]);
  assert.equal(await db.queryOne("SELECT 1 FROM personal_item_links"), undefined);
});

test("the public listing clears on navigation and rechecks on return", {
  skip: !process.env.NEO_BROWSER_FIXTURE_EVIDENCE && "Set NEO_BROWSER_FIXTURE_EVIDENCE to run Chromium.",
}, async t => {
  const { createAppServer } = await import("../src/entry/dev-server");
  const { chromium } = await import("@playwright/test");
  const { mkdir } = await import("node:fs/promises");
  const { db } = await setup(t);
  const listingA = await listing(db, true);
  const server = createAppServer({ db, publicItems: site, env: {
    APP_ENV: "test", APP_URL: site.origin, DATABASE_URL: testPostgresDatabaseUrl(), PROCESS_ROLE: "web",
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    AUTH_SESSION_SECRET: randomUUID(),
  } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const dir = process.env.NEO_BROWSER_FIXTURE_EVIDENCE! + "/public-item";
  await mkdir(dir, { recursive: true });
  const capture = async (state: string) => {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
      await page.screenshot({ path: dir + "/" + state + "-" + width + ".png", fullPage: true });
    }
  };
  const url = origin + listingA.path + "/v/" + listingA.version;
  // Change only wall time. Performance timers must still measure elapsed navigation time.
  await page.addInitScript("Date.now = () => Date.UTC(location.pathname.includes('/v/') ? 2040 : 2001, 0, 1)");
  await page.goto(url);
  await page.getByText("Scratched back").waitFor();
  await capture("current");
  await page.goto("about:blank");
  await listingA.act("price");
  await page.goBack();
  await page.getByText("This listing has changed").waitFor();
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate("document.activeElement.textContent"), "View current listing");
  await capture("changed");
  await page.keyboard.press("Enter");
  await page.getByText("₦320,000.05").waitFor();
  await listingA.act("sold");
  await page.reload();
  await page.getByText("This item has sold").waitFor();
  await capture("sold");
  assert.equal(await page.evaluate("Date.now()"), Date.UTC(2001, 0, 1));
  for (const cutoff of ["permission", "approval"]) {
    if (cutoff === "permission") {
      await db.execute("UPDATE personal_item_links SET sold_at=clock_timestamp()-interval '7 days'+interval '2 seconds'");
    } else {
      await db.execute("UPDATE personal_item_links SET sold_at=clock_timestamp()");
      await db.execute("UPDATE personal_web_reviews SET approved_until=clock_timestamp()+interval '2 seconds'");
    }
    await page.reload();
    await page.getByText("This item has sold").waitFor();
    // No manual navigation. The page must clear even with a clock decades behind.
    await page.getByText("Listing unavailable").waitFor();
  }
  await capture("unavailable");
});

test("Find another signs the buyer in separately and starts a fresh, silent review", {
  skip: !process.env.NEO_BROWSER_FIXTURE_EVIDENCE && "Set NEO_BROWSER_FIXTURE_EVIDENCE to run Chromium.",
}, async t => {
  const { createAppServer } = await import("../src/entry/dev-server");
  const { insertFixtureUser } = await import("./canonical-participant-fixture");
  const { chromium } = await import("@playwright/test");
  const { mkdir } = await import("node:fs/promises");
  const { db } = await setup(t);
  const phone = "+2348000000301";
  await insertFixtureUser(db, "buyer", phone);
  const sold = await listing(db, true);
  const expired = await listing(db, true);
  await sold.act("sold");
  await db.execute("UPDATE neo_personal_items SET expires_at=now()-interval '1 hour' WHERE reference=$1", [expired.reference]);
  assert.doesNotMatch(String((await sold.get()).body), /Find another/);
  const local = { ...site };
  const runtime: RuntimeEnv = {
    APP_ENV: "test", APP_URL: local.origin, DATABASE_URL: testPostgresDatabaseUrl(), PROCESS_ROLE: "web",
    RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    AUTH_SESSION_SECRET: randomUUID(),
  };
  let code = "";
  const server = createAppServer({ db, publicItems: local, env: runtime, itemInterest: {
    links: { lookupPublicReference, resolvePublicItem },
    routes: [{ routeId: "shop", tenantId: "neo", domain: "commerce", channel: "whatsapp", environment: "test", enabled: true } as import("../src/shared/platform/channel-routing").ChannelRoute],
    delivery: { deliver: async message => { code = message.code; } },
  } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = local.origin = runtime.APP_URL = "http://127.0.0.1:" + address.port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(7000);
  await page.route("**/*", r => r.request().url().startsWith(base + "/") ? r.continue() : r.abort());
  const dir = process.env.NEO_BROWSER_FIXTURE_EVIDENCE! + "/another";
  await mkdir(dir, { recursive: true });
  const shot = async (name: string) => {
    assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    await page.screenshot({ path: dir + "/" + name + ".png", fullPage: true });
  };
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  const rows = () => db.query<{ participant_id: string; state: string; requirements: unknown }>(
    "SELECT participant_id,state,requirements FROM neo_demand_requests ORDER BY created_at");
  const start = async (path: string) => {
    await page.goto(base + path);
    const link = page.getByRole("link", { name: "Find another" });
    assert.equal(await link.getAttribute("href"), "/interest/find-another");
    await shot(path === sold.path ? "sold" : "expired");
    await link.click();
    await page.waitForURL(base + "/interest/find-another");
    assert.doesNotMatch(await page.content(), /iPhone|Tanke|234801|350,000/);
  };
  await start(sold.path);
  await page.getByLabel("WhatsApp number").fill(phone);
  await click("Get a code");
  await page.getByLabel("6-digit code").fill(code);
  await click("Sign in");
  const review = async () => {
    const product = page.getByLabel("Item", { exact: true });
    await product.waitFor();
    assert.equal(page.url(), base + "/interest/find-another");
    assert.equal(await product.inputValue(), "");
    assert.equal(await page.getByLabel("Maximum price").inputValue(), "");
    assert.equal(await page.getByLabel("Area only").inputValue(), "");
    assert.equal(await page.getByLabel("Condition").inputValue(), "");
    await shot(page.viewportSize()!.width === 390 ? "blank" : "blank-desktop");
    await product.fill("Bicycle");
    await page.getByLabel("Condition").selectOption("used");
    await page.getByLabel("Area only").fill("Wuse");
    await page.getByLabel("Maximum price").fill("75000");
    const submitted = page.waitForRequest(r => r.method() === "POST");
    await click("Review request");
    return (await submitted).postData()!;
  };
  assert.deepEqual(await rows(), []);
  const submitted = await review();
  await page.getByText("Review your request", { exact: true }).waitFor();
  assert.equal((await rows())[0].state, "draft");
  await shot("review");
  const retry = await page.evaluate(async body => (await fetch("/interest/find-another", {
    method: "POST", body: new URLSearchParams(body),
  })).text(), submitted);
  assert.match(retry, /No new request/);
  assert.equal((await rows()).length, 1);
  await click("Discard");
  await page.getByText("Draft discarded").waitFor();
  assert.equal((await rows())[0].state, "cancelled");
  await shot("discarded");
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(expired.path);
  await review();
  await click("Confirm");
  await page.getByText("Saved privately").waitFor();
  await shot("confirmed");
  const saved = await rows();
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[1], { participant_id: "buyer", state: "active", requirements: {
    product: "Bicycle", condition: "used", location: { area: "Wuse", flexibility: "this_area" },
    priceCeiling: { amountMinor: 7500000, currency: "NGN", boundary: "at_most" }, notify: "none",
  } });
  // A prior choice on an existing request is private and must survive a repeat.
  await db.execute(`UPDATE neo_demand_requests SET requirements=jsonb_set(requirements,'{notify}','"each_match"') WHERE state='active'`);
  const before = await rows();
  await start(sold.path);
  await review();
  await page.getByText("No new request").waitFor();
  assert.doesNotMatch(await page.content(), /Bicycle|Wuse|each_match|75,000/);
  await shot("repeat");
  assert.deepEqual(await rows(), before);
  for (const table of ["item_interests", "neo_notification_intents", "neo_notification_permissions", "buyer_saved_intents"]) {
    assert.equal(await db.queryOne("SELECT 1 FROM " + table), undefined, table);
  }
});
