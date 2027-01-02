import "./support/block-network";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import test from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { readChatDraft, saveChatDraft } from "../src/commerce/chat-item-draft";
import { changeFaults, readSubmission, changeDetails, PublicationError } from "../src/commerce/owner-publication";
import { getPublicPersonalItem } from "../src/commerce/personal-items";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";

const SECRET = "owner-publication-secret";
const OWNER = "+2348000000801";
const OTHER = "+2348000000802";
const STAFF = "+2348000000811";
const ITEM = { name: "Trainers", condition: "used", area: "Tanke", price: "25000", quantity: "1", offers: "no",
  fulfilment: "pickup", days: "30" };

const value = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1]!;
const forms = (html: string) => html.match(/<form[^>]*>[\s\S]*?<\/form>/g) ?? [];
function formFields(html: string, action: string, contains = "") {
  const form = forms(html).find(part => part.includes(`action="${action}"`) && part.includes(contains));
  assert.ok(form, `no form for ${action} ${contains}`);
  return Object.fromEntries([...form.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(match => [match[1]!, match[2]!]));
}

async function world(t: test.TestContext, links?: boolean, publicItems?: { origin: string; tenantId: string }, images?: import("../src/entry/personal-item-pages").PersonalImages) {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  await createUser(db, { phoneNumber: OWNER, roles: ["buyer"] });
  await createUser(db, { phoneNumber: OTHER, roles: ["buyer"] });
  const staff = await createUser(db, { phoneNumber: STAFF, roles: ["super_admin"] });
  await db.execute("INSERT INTO personal_review_grants(tenant_id,user_id,granted_until) VALUES ('neo',$1,now()+interval '1 day')", [staff.id]);

  const sent: string[] = [];
  const composition = {
    delivery: { deliver: async (message: { code: string }) => { sent.push(message.code); } },
    routes: [{ routeId: "commerce-primary", tenantId: "neo", domain: "commerce", channel: "whatsapp", environment: "test", enabled: true }] as ChannelRoute[],
    links, images,
  };
  const env: RuntimeEnv = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5549/neo_test",
    PROCESS_ROLE: "web", RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true,
    MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
    AUTH_SESSION_SECRET: SECRET,
  };
  let server: Server | undefined;
  const stop = () => { server?.closeAllConnections(); server?.close(); };
  t.after(stop);
  const start = async () => {
    stop();
    server = createAppServer({ db, env, ownerSession: composition, publicItems });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    env.APP_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  await start();

  const browser = () => {
    const jar = new Map<string, string>();
    const send = async (path: string, body?: Record<string, string>, origin?: string) => {
      const response = await fetch(env.APP_URL + path, { redirect: "manual", method: body ? "POST" : "GET",
        body: body && new URLSearchParams(body), headers: { ...(origin ? { origin } : {}), cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
      for (const header of response.headers.getSetCookie()) {
        const [pair] = header.split(";"); const at = pair!.indexOf("=");
        jar.set(pair!.slice(0, at), pair!.slice(at + 1));
      }
      return { status: response.status, location: response.headers.get("location"), body: await response.text() };
    };
    const post = (page: string, action: string, fields: Record<string, string> = {}, contains = "") =>
      send(action, { ...formFields(page, action, contains), ...fields });
    return { jar, send, post };
  };
  const signedIn = async (phone: string) => {
    const client = browser();
    const started = await client.post((await client.send("/sell")).body, "/sell/start", { phoneNumber: phone });
    await client.post(started.body, "/sell/verify", { code: sent.at(-1)! });
    return client;
  };

  const owner = await signedIn(OWNER);
  const admin = browser();
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, STAFF)).token);
  const [adminName, adminValue] = adminSessionCookie(session, SECRET).split(";")[0]!.split("=");
  admin.jar.set(adminName!, adminValue!);

  // Staff decide the first queue entry that offers this decision.
  const decide = async (decision: string) => {
    const queue = (await admin.send("/admin/personal-items")).body;
    const form = forms(queue).find(part => part.includes(`value="${decision}"`));
    assert.ok(form, `nothing to ${decision}`);
    const response = await admin.send("/admin/personal-items",
      { csrf: value(form, "csrf"), reviewId: value(form, "reviewId"), decision, reason: "" });
    assert.equal(response.status, 303);
    return queue;
  };

  const create = async (name = "Trainers", answerFaults = true) => {
    const home = (await owner.send("/sell")).body;
    const created = await owner.post(home, "/sell/items", { ...ITEM, name });
    assert.equal(created.status, 303);
    const path = created.location!;
    const reference = path.split("/").at(-1)!;
    const page = async () => (await owner.send(path)).body;
    if (answerFaults) assert.equal((await owner.post(await page(), `${path}/no-faults`)).location, path);
    return {
      path, reference, page,
      live: () => getPublicPersonalItem(db, reference),
      row: () => db.queryOne<{ state: string; version: number }>("SELECT state, version FROM neo_personal_items WHERE reference=$1", [reference]),
    };
  };
  type Item = Awaited<ReturnType<typeof create>>;
  const approve = async (item: Item) => {
    const asked = await owner.post(await item.page(), `${item.path}/review`, { textOnly: "yes" });
    assert.equal(asked.status, 303);
    await decide("approved");
  };
  // Opens the confirmation page for an action and returns it.
  const prepare = async (item: Item, action: string) => {
    const prepared = await owner.post(await item.page(), `${item.path}/prepare`, {}, `value="${action}"`);
    assert.equal(prepared.location, `${item.path}/confirm`, prepared.body);
    return (await owner.send(prepared.location!)).body;
  };
  const answer = (item: Item, confirmation: string, choice: "confirm" | "cancel") =>
    owner.post(confirmation, `${item.path}/decide`, { choice });
  const run = async (item: Item, action: string) => {
    const response = await answer(item, await prepare(item, action), "confirm");
    assert.equal(response.status, 200, response.body);
    return response.body;
  };
  const decisions = async () => (await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM personal_web_decisions"))!.count;
  return { db, env, sent, owner, admin, browser, start, signedIn, decide, create, approve, prepare, answer, run, decisions };
}

test("approve, preview, cancel, publish once and repeat after a restart", async t => {
  const w = await world(t);
  const item = await w.create();
  await w.owner.post(await item.page(), `${item.path}/description`, { text: "Keep this to myself" });
  assert.doesNotMatch(await item.page(), /Review and publish/);
  await w.approve(item);
  const approvedPage = await item.page();
  assert.match(approvedPage, /Nothing is public until you publish it/);
  assert.doesNotMatch(approvedPage, /allowStatus/);
  assert.equal((await w.owner.send(`${item.path}/confirm`)).location, item.path, "nothing is waiting yet");

  const first = await w.prepare(item, "publish");
  assert.match(first, /Publish this item\?/);
  assert.match(first, /Link sharing isn’t available here\./);
  assert.match(first, /₦25,000/);
  assert.match(first, /Listed for 30 days, until /);
  assert.doesNotMatch(first, /Keep this to myself|8000000801/);
  const cancelled = await w.answer(item, first, "cancel");
  assert.match(cancelled.body, /Cancelled\. Nothing changed\./);
  assert.deepEqual(await item.row(), { state: "draft", version: (await item.row())!.version });
  assert.equal(await item.live(), undefined);
  // The cancelled confirmation can never publish, even when the other button is replayed.
  assert.match((await w.answer(item, first, "confirm")).body, /Cancelled\. Nothing changed\./);
  assert.equal((await item.row())!.state, "draft");

  const second = await w.prepare(item, "publish");
  const published = await w.answer(item, second, "confirm");
  assert.match(published.body, /You published this item\./);
  assert.match(published.body, /Link sharing isn’t available here\./);
  assert.equal((await item.live())!.priceKobo, 2_500_000);
  const version = (await item.row())!.version;

  await w.start();
  const repeated = await w.answer(item, second, "confirm");
  assert.match(repeated.body, /You published this item\./);
  assert.match((await w.answer(item, second, "cancel")).body, /You published this item\./);
  assert.equal((await item.row())!.version, version);
  assert.equal(await w.decisions(), 2);
  assert.equal(w.sent.length, 1, "only the sign-in code was ever sent");

  await w.run(item, "withdraw");
  assert.equal(await item.live(), undefined);
  const late = await w.answer(item, second, "confirm");
  assert.match(late.body, /You published this item\.[\s\S]*Withdrawn\. Buyers do not see it\./);
  assert.equal(await item.live(), undefined);
});

test("erasure removes the owner's answers and the waiting price", async t => {
  const w = await world(t);
  const item = await w.create();
  await w.approve(item);
  await w.run(item, "publish");
  await w.owner.post(await item.page(), `${item.path}/price`, { price: "20000" });
  const owner = await w.db.queryOne<{ id: string }>("SELECT id FROM users WHERE phone_number=$1", [OWNER]);
  const admin = await createUser(w.db, { phoneNumber: "+2348000000899", roles: ["ops_admin"] });
  const opened = await createPrivacyDeletionRequest(w.db, { userId: owner!.id, phoneNumber: OWNER });
  const done = await reviewPrivacyRequest(w.db, { actor: { actorType: "admin", actorId: admin.id }, requestId: opened.request.id,
    status: "completed", notes: "erase", executionEnabled: true,
    uploadStorage: { put: async () => {}, get: async () => Buffer.alloc(0), remove: async () => {} } });
  assert.equal(done.status, "completed");
  for (const table of ["personal_web_decisions", "personal_web_submissions", "personal_web_reviews", "neo_personal_items"]) {
    assert.equal((await w.db.queryOne<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`))!.count, 0, table);
  }
  assert.equal(await item.live(), undefined);
});

test("publish and cancel racing have one winner, and a failed write leaves the draft", async t => {
  const w = await world(t);
  const item = await w.create();
  await w.approve(item);
  const race = await w.prepare(item, "publish");
  const [confirm, cancel] = await Promise.all([w.answer(item, race, "confirm"), w.answer(item, race, "cancel")]);
  const notice = (body: string) => /You published this item\.|Cancelled\. Nothing changed\./.exec(body)![0];
  assert.equal(notice(confirm.body), notice(cancel.body));
  assert.equal(await w.decisions(), 1);
  assert.equal((await item.row())!.state, notice(confirm.body).startsWith("You") ? "published" : "draft");

  const second = await w.create("Sandals");
  await w.approve(second);
  const confirmation = await w.prepare(second, "publish");
  const before = await second.row();
  await w.db.execute(`CREATE FUNCTION refuse_decision() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
  await w.db.execute("CREATE TRIGGER refuse_decision BEFORE INSERT ON personal_web_decisions FOR EACH ROW EXECUTE FUNCTION refuse_decision()");
  assert.equal((await w.answer(second, confirmation, "confirm")).status, 500);
  assert.deepEqual(await second.row(), before);
  assert.equal(await second.live(), undefined);
  await w.db.execute("DROP TRIGGER refuse_decision ON personal_web_decisions");
  assert.match((await w.answer(second, confirmation, "confirm")).body, /You published this item\./);
});

test("edits, withdrawn approval and other people cannot use a confirmation", async t => {
  const w = await world(t);
  const item = await w.create();
  await w.approve(item);
  const confirmation = await w.prepare(item, "publish");

  const stranger = await w.signedIn(OTHER);
  assert.equal((await stranger.send(item.path)).status, 404);
  assert.equal((await stranger.send(`${item.path}/confirm`)).status, 404);
  const forwarded = await stranger.send(`${item.path}/decide`, { ...formFields(confirmation, `${item.path}/decide`), choice: "confirm" });
  assert.equal(forwarded.status, 403);
  assert.equal((await item.row())!.state, "draft");

  await w.owner.post(await item.page(), `${item.path}/faults`, { fault: "Loose sole" });
  assert.equal((await w.owner.send(`${item.path}/confirm`)).location, item.path);
  const stale = await w.answer(item, confirmation, "confirm");
  assert.equal(stale.status, 400);
  assert.match(stale.body, /This item changed/);
  assert.equal((await item.row())!.state, "draft");
  assert.equal(await w.decisions(), 0);

  await w.approve(item);
  const withdrawn = await w.prepare(item, "publish");
  await w.decide("revoked");
  assert.equal((await w.owner.send(`${item.path}/confirm`)).location, item.path);
  const refused = await w.answer(item, withdrawn, "confirm");
  assert.equal(refused.status, 400);
  assert.match(refused.body, /Staff need to approve this first/);
  assert.equal((await item.row())!.state, "draft");
  assert.equal(await w.decisions(), 0);
});

test("a new price waits for staff and the owner while buyers keep the old one", async t => {
  const w = await world(t);
  const item = await w.create();
  await w.approve(item);
  await w.run(item, "publish");
  const price = async (amount: string) => w.owner.post(await item.page(), `${item.path}/price`, { price: amount });

  assert.match((await price("25000")).body, /Check the details/);
  assert.equal((await price("20000")).status, 303);
  assert.match(await item.page(), /new price ₦20,000 is waiting for staff review\. The published price has not changed/);
  assert.equal((await item.live())!.priceKobo, 2_500_000);

  // Staff see both the waiting price and the approval behind what is live.
  const queue = (await w.admin.send("/admin/personal-items")).body;
  assert.match(queue, /Price change\. Published now at ₦25,000/);
  assert.match(queue, /value="revoked"/);
  await w.decide("approved");
  assert.equal((await item.live())!.priceKobo, 2_500_000, "approval alone changes nothing");
  const confirmation = await w.prepare(item, "price");
  assert.match(confirmation, /₦20,000/);
  assert.match((await w.answer(item, confirmation, "confirm")).body, /You changed the price\./);
  assert.equal((await item.live())!.priceKobo, 2_000_000);
  assert.doesNotMatch(await item.page(), /Discard new price/);

  // A changed proposal drops the confirmation made for the earlier one.
  await price("18000");
  await w.decide("approved");
  const outdated = await w.prepare(item, "price");
  await price("17000");
  assert.equal((await w.answer(item, outdated, "confirm")).status, 400);
  assert.equal((await item.live())!.priceKobo, 2_000_000);

  // A refused price never blocks the published one, once discarded.
  await w.decide("rejected");
  assert.match(await item.page(), /did not approve the new price ₦17,000/);
  assert.equal((await price("17000")).status, 303);
  assert.match(await item.page(), /new price ₦17,000 is waiting for staff review/);
  await w.decide("rejected");
  await w.run(item, "pause");
  assert.equal(await item.live(), undefined);
  const blocked = await w.owner.post(await item.page(), `${item.path}/prepare`, {}, `value="resume"`);
  assert.equal(blocked.status, 400);
  assert.match(blocked.body, /Staff need to approve this first/);
  assert.equal((await w.owner.post(await item.page(), `${item.path}/discard-price`)).status, 303);
  await w.run(item, "resume");
  assert.equal((await item.live())!.priceKobo, 2_000_000);

  // Withdrawing the live approval while another price is waiting hides the item for good.
  await price("15000");
  await w.decide("revoked");
  assert.equal(await item.live(), undefined);
  assert.equal((await w.db.queryOne<{ count: number }>(
    "SELECT count(*)::int AS count FROM personal_web_reviews WHERE decision IN ('pending','approved')"))!.count, 0);
  assert.match(await item.page(), /did not approve the new price|approval was withdrawn/);

  // Approved again while still published: it shows only after the owner pauses and resumes.
  await w.owner.post(await item.page(), `${item.path}/discard-price`);
  await w.approve(item);
  assert.match(await item.page(), /Pause it, then resume it/);
  assert.equal(await item.live(), undefined);
  await w.run(item, "pause");
  await w.run(item, "resume");
  assert.equal((await item.live())!.priceKobo, 2_000_000);
});

test("pause, resume, sold and withdraw each need their own confirmation", async t => {
  const w = await world(t, true);
  const item = await w.create();
  await w.approve(item);
  assert.doesNotMatch(await item.page(), /name="allowStatus"/);
  assert.equal((await w.owner.post(await item.page(), item.path + "/prepare",
    { allowStatus: "yes" }, 'value="publish"')).status, 400);
  await w.run(item, "publish");

  assert.doesNotMatch(await item.page(), /href="[^"]+\/share"/);
  const pause = await w.prepare(item, "pause");
  assert.ok((await item.live()), "asking changes nothing");
  await w.answer(item, pause, "confirm");
  assert.equal(await item.live(), undefined);
  assert.match(await item.page(), /Paused\. Buyers do not see it\./);
  await w.run(item, "resume");
  assert.ok(await item.live());

  assert.match(await w.run(item, "sold"), /Marked as sold/);
  assert.equal(await item.live(), undefined);
  assert.doesNotMatch(await item.page(), /Manage|Review and publish|Send for staff review/);
});

test("Reapproval and resume cannot restore a withdrawn link", async t => {
  const site = { origin: "", tenantId: "neo" };
  const w = await world(t, true, site);
  site.origin = w.env.APP_URL!;
  const item = await w.create();
  await w.approve(item);
  assert.match(await item.page(), /name="allowStatus"/);
  await w.run(item, "publish");
  const path = item.path + "/share";
  const fields = { csrf: value((await w.owner.send(path)).body, "csrf") };
  const original = await w.owner.send(path, fields, site.origin);
  assert.equal(original.status, 200);
  const stable = original.body.split("/v/")[0]!;
  assert.equal((await fetch(stable)).status, 200);
  await w.decide("revoked");
  assert.equal((await fetch(stable)).status, 404);
  await w.approve(item);
  await w.run(item, "pause");
  await w.run(item, "resume");
  assert.ok(await item.live());
  assert.equal((await fetch(stable)).status, 404);
  assert.equal((await fetch(original.body)).status, 404);
  assert.ok(!(await item.page()).includes(path));
  assert.equal((await w.owner.send(path)).status, 403);
  assert.equal((await w.owner.send(path, fields, site.origin)).status, 403);
});

test("Copy link requires a same-origin action from the session that opened the page", async t => {
  const site = { origin: "", tenantId: "neo" };
  const w = await world(t, true, site);
  site.origin = w.env.APP_URL!;
  const item = await w.create();
  await w.approve(item);
  await w.run(item, "publish");
  const path = item.path + "/share";
  const fields = { csrf: value((await w.owner.send(path)).body, "csrf") };
  assert.equal((await w.owner.send(path, fields)).status, 403);
  assert.equal((await w.owner.send(path, fields, "https://example.invalid")).status, 403);
  assert.equal((await w.owner.send(path, fields, site.origin)).status, 200);
  await w.db.execute("UPDATE commerce_web_challenges SET created_at=created_at-interval '2 minutes'");
  const second = await w.signedIn(OWNER);
  assert.equal((await second.send(path, fields, site.origin)).status, 403);
  assert.equal((await second.send(path, { csrf: value((await second.send(path)).body, "csrf") }, site.origin)).status, 200);
});

test("Copy link checks the active owner, site and approved version on every click", {
  skip: !process.env.NEO_BROWSER_FIXTURE_EVIDENCE && "Set NEO_BROWSER_FIXTURE_EVIDENCE to run Chromium.",
}, async t => {
  const { chromium } = await import("@playwright/test");
  const { mkdir } = await import("node:fs/promises");
  const site = { origin: "http://localhost:9999", tenantId: "neo" };
  const w = await world(t, true, site);
  const item = await w.create();
  await w.approve(item);
  await w.run(item, "publish");
  const path = item.path + "/share";
  assert.ok(!(await item.page()).includes(path));
  const base = site.origin = w.env.APP_URL!;
  site.tenantId = "other";
  assert.ok(!(await item.page()).includes(path));
  site.tenantId = "neo";
  assert.equal((await (await w.signedIn(OTHER)).send(path)).status, 404);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(7000);
  await page.route("**/*", r => r.request().url().startsWith(base + "/") ? r.continue() : r.abort());
  await page.context().addCookies([{ name: "neo_owner_session", value: w.owner.jar.get("neo_owner_session")!, url: base + "/sell/" }]);
  const dir = process.env.NEO_BROWSER_FIXTURE_EVIDENCE!;
  await mkdir(dir, { recursive: true });
  await page.goto(base + item.path);
  await page.getByRole("link", { name: "Share", exact: true }).click();
  await page.waitForURL(base + path);
  assert.ok(!(await page.content()).includes(item.reference));
  assert.doesNotMatch(await page.content(), /234800|\/i\/[A-Za-z0-9_-]{32}/);
  assert.equal(await page.getByText("Prepare card").count(), 0);
  const copy = page.getByRole("button", { name: "Copy link" });
  await copy.click();
  await page.getByText("Link copied.", { exact: true }).waitFor();
  const url = await page.evaluate<string>("navigator.clipboard.readText()");
  assert.equal(new URL(url).origin, base);
  assert.match(new URL(url).pathname, /^\/i\/[A-Za-z0-9_-]{32}\/v\/\d+$/);
  assert.ok(!url.includes(item.reference));
  assert.equal((await fetch(url)).status, 200);
  await page.screenshot({ path: dir + "/copied.png", fullPage: true });
  await w.run(item, "pause");
  await w.run(item, "resume");
  await page.evaluate("navigator.clipboard.writeText('unchanged')");
  const refused = async () => {
    const response = page.waitForResponse(r => r.request().method() === "POST");
    await copy.click();
    const denied = await response;
    assert.equal(denied.status(), 403);
    assert.ok(!(await denied.text()).includes(url));
    await page.getByText(/Couldn’t copy/).waitFor();
    assert.equal(await page.evaluate("navigator.clipboard.readText()"), "unchanged");
    assert.ok(!(await page.content()).includes(url));
  };
  await refused();
  await page.screenshot({ path: dir + "/stale.png", fullPage: true });
  await page.reload();
  await w.db.execute("UPDATE personal_web_reviews SET approved_until=now()-interval '1 minute' WHERE decision='approved'");
  await refused();
  assert.ok(!(await item.page()).includes(path));
});

test("Download card uses only the approved derivative and rechecks before saving", {
  skip: !process.env.NEO_BROWSER_FIXTURE_EVIDENCE && "Set NEO_BROWSER_FIXTURE_EVIDENCE to run Chromium.",
}, async t => {
  const { chromium } = await import("@playwright/test");
  const { mkdir } = await import("node:fs/promises");
  const { createPersonalImageProcessor } = await import("../src/commerce/personal-image-processor");
  const { default: sharp } = await import("sharp");
  const dir = process.env.NEO_BROWSER_FIXTURE_EVIDENCE!;
  await mkdir(dir, { recursive: true });
  const objects = new Map<string, Buffer>();
  const reads: string[] = [];
  const site = { origin: "", tenantId: "neo" };
  const w = await world(t, true, site, { processor: createPersonalImageProcessor(), storage: {
    put: async (key, file) => { objects.set(key, file.data); },
    remove: async key => { objects.delete(key); },
    get: async key => { reads.push(key); return objects.get(key)!; },
  } });
  const base = site.origin = w.env.APP_URL!;
  const item = await w.create("Woven rug");
  const original = await sharp({ create: { width: 600, height: 300, channels: 3, background: "#135048" } })
    .composite([0, 1, 2, 3, 4].map(n => ({
      input: { create: { width: 32, height: 300, channels: 3 as const, background: "#f6cb84" } }, left: 44 + n * 120, top: 0,
    }))).withExif({ IFD0: { Artist: "private creator" } }).png().toBuffer();
  const session = w.owner.jar.get("neo_owner_session")!;
  const proof = /"x-neo-form-proof": "([^"]+)"/.exec(await item.page())![1]!;
  const upload = await fetch(base + item.path + "/media", { method: "POST", headers: {
    cookie: "neo_owner_session=" + session, "x-neo-form-proof": proof, "content-type": "image/png", origin: base,
  }, body: original });
  assert.equal(upload.status, 204);
  await w.owner.post(await item.page(), item.path + "/faults", { fault: "Frayed edge" });
  await w.approve(item);
  await w.run(item, "publish");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  await page.context().addCookies([{ name: "neo_owner_session", value: session, url: base + "/sell/" }]);
  await page.route("**/*", r => r.request().url().startsWith(base + "/") ? r.continue() : r.abort());
  await page.goto(base + item.path + "/share");
  const prepare = page.getByRole("button", { name: "Prepare card" });
  const save = page.getByRole("button", { name: "Download card" });
  await prepare.click();
  await save.waitFor();
  const summary = await page.locator("#prepared-card p").textContent() ?? "";
  assert.match(summary, /Woven rug.*₦25,000.00.*Tanke.*Frayed edge.*Advertised.*Check availability on Neo.*\/i\/[a-f0-9]{32}\/v\/\d+/);
  assert.ok(!summary.includes(item.reference));
  assert.ok(reads.length && reads.every(key => !objects.get(key)!.equals(original)));
  assert.ok(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"));
  await page.screenshot({ path: dir + "/preview.png", fullPage: true });
  let count = 0;
  page.on("download", () => count++);
  const download = page.waitForEvent("download");
  await save.click();
  await (await download).saveAs(dir + "/card.png");
  const { readFile } = await import("node:fs/promises");
  const png = await readFile(dir + "/card.png");
  const meta = await sharp(png).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height, meta.exif, meta.xmp], ["png", 1080, 1350, undefined, undefined]);
  await save.waitFor({ state: "hidden" });
  await prepare.click();
  await save.waitFor();
  await w.owner.post(await item.page(), item.path + "/price", { price: "20999.05" });
  await w.decide("approved");
  await w.run(item, "price");
  await save.click();
  await page.getByText(/Card unavailable/).waitFor();
  assert.equal(await page.locator("#prepared-card p").textContent() ?? "", "");
  assert.equal(count, 1);
  await page.screenshot({ path: dir + "/unavailable.png", fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.reload();
  const key = reads[0]!;
  const good = objects.get(key)!;
  objects.set(key, Buffer.alloc(good.length));
  await prepare.click();
  await page.getByText(/Card unavailable/).waitFor();
  assert.equal(await save.count(), 0);
  objects.set(key, good);

  // A cancelled device sheet never downloads or reports success.
  await page.evaluate(`Object.defineProperties(navigator, {
    canShare: {value: () => true}, share: {value: async () => { throw new DOMException("cancel", "AbortError"); }}
  })`);
  await prepare.click();
  await save.waitFor();
  assert.match(await page.locator("#prepared-card p").textContent() ?? "", /₦20,999\.05/);
  await page.screenshot({ path: dir + "/desktop.png", fullPage: true });
  await page.getByRole("button", { name: "Share card" }).click();
  await page.getByText("Sharing cancelled.").waitFor();
  assert.equal(await save.count(), 0);

  // Even if the device clock is behind, the prepared image disappears at the earlier cutoff.
  await page.clock.setFixedTime(new Date("2020-01-01T00:00:00Z"));
  await w.db.execute("UPDATE personal_web_reviews SET approved_until=clock_timestamp()+interval '3 seconds' WHERE decision='approved'");
  await prepare.click();
  await save.waitFor();
  await page.getByText(/Card unavailable/).waitFor();
  assert.equal(await save.count(), 0);
  assert.equal(await page.locator("#prepared-card p").textContent(), "");
  await w.db.execute("UPDATE personal_web_reviews SET approved_until=clock_timestamp()+interval '1 hour' WHERE decision='approved'");

  // The listing loses approval between rendering the PNG and the second check.
  await page.route("**/share", async route => {
    if (route.request().postData()?.includes("card=check")) {
      await w.db.execute("UPDATE personal_web_reviews SET approved_until=now()-interval '1 minute' WHERE decision='approved'");
    }
    await route.continue();
  });
  await prepare.click();
  await page.getByText(/Card unavailable/).waitFor();
  assert.equal(await save.count(), 0);
  assert.equal(count, 1);
});

// The approvals staff can withdraw, as the queue shows them.
const withdrawable = async (w: Awaited<ReturnType<typeof world>>) =>
  ((await w.admin.send("/admin/personal-items")).body.match(/<section[\s\S]*?<\/section>/g) ?? [])
    .filter(section => section.includes('value="revoked"'));

for (const proposal of ["pending", "rejected", "approved"] as const) {
  test(`staff can withdraw the approval behind a paused listing while a new price is ${proposal}`, async t => {
    const site = { origin: "", tenantId: "neo" };
    const w = await world(t, true, site);
    site.origin = w.env.APP_URL!;
    const item = await w.create();
    await w.approve(item);
    await w.run(item, "publish");
    // An earlier confirmed price leaves a superseded approval at ₦25,000.
    await w.owner.post(await item.page(), `${item.path}/price`, { price: "20000" });
    await w.decide("approved");
    await w.run(item, "price");
    const path = item.path + "/share";
    const form = { csrf: value((await w.owner.send(path)).body, "csrf") };
    const copy = () => w.owner.send(path, form, site.origin);
    const copied = await copy();
    assert.equal(copied.status, 200);
    const exact = copied.body;
    const stable = exact.split("/v/")[0]!;
    assert.notEqual(stable, exact);
    assert.equal((await fetch(stable)).status, 200);
    assert.equal((await fetch(exact)).status, 200);
    await w.owner.post(await item.page(), `${item.path}/price`, { price: "18000" });
    if (proposal !== "pending") await w.decide(proposal);
    await w.run(item, "pause");

    const checkClosed = async () => {
      assert.equal((await fetch(stable)).status, 404);
      assert.equal((await fetch(exact)).status, 404);
      assert.equal((await copy()).status, 403);
      assert.equal((await w.owner.send(path)).status, 403);
      assert.ok(!(await item.page()).includes(path));
    };
    await checkClosed();
    const shown = await withdrawable(w);
    const bound = shown.filter(section => !section.includes("Price change"));
    assert.equal(bound.length, 1, "one approval stands behind the listing");
    assert.match(bound[0]!, /₦20,000/);
    assert.ok(shown.every(section => !section.includes("<dd>₦25,000</dd>")), "a superseded approval is not offered");

    // Only a granted reviewer sees it.
    await w.db.execute("UPDATE personal_review_grants SET revoked_at=now()");
    assert.equal((await withdrawable(w)).length, 0);
    await w.db.execute("UPDATE personal_review_grants SET revoked_at=NULL");

    const response = await w.admin.send("/admin/personal-items",
      { csrf: value(bound[0]!, "csrf"), reviewId: value(bound[0]!, "reviewId"), decision: "revoked", reason: "" });
    assert.equal(response.status, 303);
    assert.equal((await withdrawable(w)).length, 0, "no older approval takes its place");
    // A withdrawal recorded before others were withdrawn with it leaves older rows approved.
    await w.db.execute("UPDATE personal_web_reviews SET decision='approved' WHERE publication_version IS NOT NULL AND id<>$1",
      [value(bound[0]!, "reviewId")]);
    assert.equal((await withdrawable(w)).length, 0, "still none");

    assert.equal((await w.owner.post(await item.page(), `${item.path}/discard-price`)).status, 303);
    const resumed = await w.owner.post(await item.page(), `${item.path}/prepare`, {}, `value="resume"`);
    assert.equal(resumed.status, 400);
    assert.match(resumed.body, /Staff need to approve this first/);
    assert.equal(await item.live(), undefined);
    assert.equal((await item.row())!.state, "paused");

    // Fresh approval restores the listing, never the withdrawn link.
    await w.approve(item);
    await w.run(item, "resume");
    assert.ok(await item.live());
    await checkClosed();
  });
}

test("a chat draft opens prefilled after sign-in, and the owner finishes it", async t => {
  const { db, browser, sent } = await world(t);
  const context = canonicalEntryFromVerifiedRoute(
    { routeId: "commerce-primary", tenantId: "neo", domain: "commerce", enabled: true }, OWNER)!;
  const userId = (await resolveCanonicalParticipant(db, context))!.userId;
  const { reference } = await db.transaction(tx => saveChatDraft(tx, context, userId, { creationKey: "consent-1",
    fields: { name: "iPhone 13", priceKobo: 35_000_050, area: "Tanke Ilorin", condition: "used", storageGB: 128 } }));
  const path = `/sell/items/${reference}`;

  const phone = browser();
  const turnedAway = await phone.send(path);
  assert.equal(turnedAway.location, "/sell");
  // Age the code the helper used, so a new one can be asked for.
  await db.execute("UPDATE commerce_web_challenges SET created_at=$1", [new Date(Date.now() - 3_600_000).toISOString()]);
  const started = await phone.post((await phone.send("/sell")).body, "/sell/start", { phoneNumber: OWNER });
  const signedInAgain = await phone.post(started.body, "/sell/verify", { code: sent.at(-1)! });
  assert.equal(signedInAgain.location, path, signedInAgain.body);

  const page = (await phone.send(path)).body;
  for (const shown of ['name="name" required maxlength="80" value="iPhone 13"', 'value="350000.5"', 'value="Tanke Ilorin"',
    'value="used" selected', 'name="storageGB" inputmode="numeric" maxlength="5" value="128"']) assert.ok(page.includes(shown), shown);
  // Nothing was answered for these, so nothing is filled in or chosen.
  assert.ok(page.includes('name="quantity" inputmode="numeric" maxlength="6">'));
  assert.doesNotMatch(page, /value="(pickup|no)" selected|NaN/);

  // Saving an unfinished form keeps the unanswered ones unanswered.
  const partial = { name: "iPhone 13", condition: "used", area: "Tanke Ilorin", price: "350000.50", quantity: "2", offers: "",
    fulfilment: "", days: "", model: "", variant: "", size: "", storageGB: "128", battery: "" };
  assert.equal((await phone.post(page, `${path}/details`, partial)).location, path);
  const half = (await db.transaction(tx => readChatDraft(tx, userId, reference)))!;
  assert.deepEqual(half.missing, ["acceptsOffers", "fulfilment", "durationDays", "faults"]);
  assert.equal(half.fields.acceptsOffers, undefined);
  const reloaded = (await phone.send(path)).body;
  assert.doesNotMatch(reloaded, /value="(yes|no|pickup)" selected/);
  assert.ok(reloaded.includes('value="2"'));
  // The new item form still needs every answer.
  const home = (await phone.send("/sell")).body;
  assert.equal((await phone.post(home, "/sell/items", { ...ITEM, offers: "" })).status, 400);
  const filled = { name: "iPhone 13", condition: "used", area: "Tanke Ilorin", price: "350000.50", quantity: "1", offers: "yes",
    fulfilment: "pickup", days: "30", model: "", variant: "", size: "", storageGB: "", battery: "" };
  const saved = await phone.post(reloaded, `${path}/details`, filled);
  assert.equal(saved.location, path, saved.body);
  const draft = (await db.transaction(tx => readChatDraft(tx, userId, reference)))!;
  assert.deepEqual(draft.missing, ["faults"]);
  assert.equal(draft.version, 3);
  assert.equal(draft.fields.storageGB, undefined);
  assert.equal(draft.fields.acceptsOffers, true);
  assert.equal((await phone.post(page, `${path}/details`, filled)).status, 400);
  assert.equal(await getPublicPersonalItem(db, reference), undefined);

  // Another account that follows the same link gets nothing of it.
  const other = browser();
  await other.send(path);
  const theirs = await other.post((await other.send("/sell")).body, "/sell/start", { phoneNumber: OTHER });
  assert.equal((await other.post(theirs.body, "/sell/verify", { code: sent.at(-1)! })).location, path);
  const refused = await other.send(path);
  assert.equal(refused.status, 404);
  assert.doesNotMatch(refused.body, /iPhone|Tanke/);
  // The request is forgotten, so the next sign-in does not come back to the refusal.
  assert.equal(other.jar.get("neo_owner_return"), "");
});

test("a chat draft past its 30 days cannot be opened or changed, even by a form already on screen", async t => {
  const { db, owner } = await world(t);
  const context = canonicalEntryFromVerifiedRoute(
    { routeId: "commerce-primary", tenantId: "neo", domain: "commerce", enabled: true }, OWNER)!;
  const userId = (await resolveCanonicalParticipant(db, context))!.userId;
  const { reference } = await db.transaction(tx => saveChatDraft(tx, context, userId, { creationKey: "consent-2",
    fields: { name: "Old radio", priceKobo: 500_000, area: "Tanke", condition: "used", quantity: 1, acceptsOffers: false,
      fulfilment: "pickup", durationDays: 30 } }));
  const path = `/sell/items/${reference}`;
  const page = (await owner.send(path)).body;
  assert.match(page, /Old radio/);
  const stored = () => db.queryOne(`SELECT i.facts, i.version, s.revision,
    (SELECT count(*)::int FROM personal_web_reviews r WHERE r.submission_id=s.id) AS reviews
    FROM neo_personal_items i JOIN personal_web_submissions s ON s.reference=i.reference WHERE i.reference=$1`, [reference]);
  await db.execute("UPDATE personal_web_submissions SET draft_until=now()-interval '1 second' WHERE reference=$1", [reference]);
  const before = await stored();

  for (const read of [path, `${path}/confirm`, `${path}/photo/0`]) {
    const response = await owner.send(read);
    assert.equal(response.status, 404, read);
    assert.doesNotMatch(response.body, /Old radio/);
  }
  assert.doesNotMatch((await owner.send("/sell")).body, /Old radio/);
  const filled = { name: "New radio", condition: "used", area: "Tanke", price: "1", quantity: "1", offers: "no",
    fulfilment: "pickup", days: "30", model: "", variant: "", size: "", storageGB: "", battery: "" };
  for (const [action, fields] of [["details", filled], ["faults", { fault: "Scratched" }], ["review", { textOnly: "yes" }]] as const) {
    assert.equal((await owner.post(page, `${path}/${action}`, fields)).status, 404, action);
  }
  await assert.rejects(db.transaction(tx => changeDetails(tx, context, userId, reference, 1, { name: "New radio" })),
    (error: unknown) => error instanceof PublicationError && error.code === "unavailable");
  assert.deepEqual(await stored(), before);
});

test("faults stay unanswered until the owner says, and only then can staff be asked", async t => {
  const { db, owner, create } = await world(t);
  const context = canonicalEntryFromVerifiedRoute(
    { routeId: "commerce-primary", tenantId: "neo", domain: "commerce", enabled: true }, OWNER)!;
  const userId = (await resolveCanonicalParticipant(db, context))!.userId;
  const { reference } = await db.transaction(tx => saveChatDraft(tx, context, userId, { creationKey: "consent-faults",
    fields: { name: "Blender", priceKobo: 500_000, area: "Tanke", condition: "used", quantity: 1, acceptsOffers: false,
      fulfilment: "pickup", durationDays: 30 } }));
  const path = `/sell/items/${reference}`;
  const page = async () => (await owner.send(path)).body;
  const faults = async () => (await db.transaction(tx => readChatDraft(tx, userId, reference)))!.fields.faults;

  assert.match(await page(), /<dt>Faults<\/dt><dd>Not answered<\/dd>/);
  assert.equal((await owner.post(await page(), `${path}/review`, { textOnly: "yes" })).status, 400);
  assert.equal(await faults(), undefined);

  assert.equal((await owner.post(await page(), `${path}/faults`, { fault: "Loose lid" })).location, path);
  assert.equal((await owner.post(await page(), `${path}/remove-fault`)).location, path);
  // Taking a fault off does not say there are none.
  assert.equal(await faults(), undefined);

  assert.equal((await owner.post(await page(), `${path}/no-faults`)).location, path);
  assert.deepEqual(await faults(), []);
  const answered = await page();
  assert.match(answered, /<dt>Faults<\/dt><dd>None listed<\/dd>/);
  assert.doesNotMatch(answered, /\/no-faults"/);
  assert.equal((await owner.post(answered, `${path}/review`, { textOnly: "yes" })).location, path);

  // A web item starts unanswered too, and removing its last fault asks again.
  const web = await create("Kettle", false);
  assert.match(await web.page(), /<dt>Faults<\/dt><dd>Not answered<\/dd>/);
  assert.equal((await owner.post(await web.page(), `${web.path}/review`, { textOnly: "yes" })).status, 400);
  const asked = await web.page();
  await owner.post(asked, `${web.path}/faults`, { fault: "Dented" });

  // "No faults" never wipes listed faults: not from an older page, and not through the service.
  const change = async (what: { none: true } | { remove: number }) => {
    const { revision } = await readSubmission(db, userId, web.reference);
    return db.transaction(tx => changeFaults(tx, context, userId, web.reference, revision, what));
  };
  const refused = (error: unknown) => error instanceof PublicationError && error.code === "invalid";
  assert.equal((await owner.post(asked, `${web.path}/no-faults`)).status, 400);
  await assert.rejects(change({ none: true }), refused);
  assert.match(await web.page(), /<dt>Faults<\/dt><dd>Dented<\/dd>/);
  await owner.post(await web.page(), `${web.path}/remove-fault`);
  assert.match(await web.page(), /<dt>Faults<\/dt><dd>Not answered<\/dd>/);

  // Nor does removing a fault that is not there undo an answer.
  await owner.post(await web.page(), `${web.path}/no-faults`);
  await assert.rejects(change({ remove: 0 }), refused);
  assert.match(await web.page(), /<dt>Faults<\/dt><dd>None listed<\/dd>/);
});
