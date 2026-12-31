import assert from "node:assert/strict";
import type { Server } from "node:http";
import test from "node:test";

import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { getPublicPersonalItem } from "../src/commerce/personal-items";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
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

async function world(t: test.TestContext, links?: boolean) {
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
    links,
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
    server = createAppServer({ db, env, ownerSession: composition });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    env.APP_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  await start();

  const browser = () => {
    const jar = new Map<string, string>();
    const send = async (path: string, body?: Record<string, string>) => {
      const response = await fetch(env.APP_URL + path, { redirect: "manual", method: body ? "POST" : "GET",
        body: body && new URLSearchParams(body), headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } });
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

  const create = async (name = "Trainers") => {
    const home = (await owner.send("/sell")).body;
    const created = await owner.post(home, "/sell/items", { ...ITEM, name });
    assert.equal(created.status, 303);
    const path = created.location!;
    const reference = path.split("/").at(-1)!;
    const page = async () => (await owner.send(path)).body;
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
  return { db, sent, owner, admin, start, signedIn, decide, create, approve, prepare, answer, run, decisions };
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
  assert.match(await item.page(), /name="allowStatus"/);
  await w.run(item, "publish");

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

// The approvals staff can withdraw, as the queue shows them.
const withdrawable = async (w: Awaited<ReturnType<typeof world>>) =>
  ((await w.admin.send("/admin/personal-items")).body.match(/<section[\s\S]*?<\/section>/g) ?? [])
    .filter(section => section.includes('value="revoked"'));

for (const proposal of ["pending", "rejected", "approved"] as const) {
  test(`staff can withdraw the approval behind a paused listing while a new price is ${proposal}`, async t => {
    const w = await world(t);
    const item = await w.create();
    await w.approve(item);
    await w.run(item, "publish");
    // An earlier confirmed price leaves a superseded approval at ₦25,000.
    await w.owner.post(await item.page(), `${item.path}/price`, { price: "20000" });
    await w.decide("approved");
    await w.run(item, "price");
    await w.owner.post(await item.page(), `${item.path}/price`, { price: "18000" });
    if (proposal !== "pending") await w.decide(proposal);
    await w.run(item, "pause");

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
  });
}
