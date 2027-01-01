import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { runSandboxDeliveries } from "../src/commerce/personal-delivery-sandbox";
import { createAppServer } from "../src/entry/dev-server";
import type { InterestSite } from "../src/entry/item-interest";
import { webResponseForRequest } from "../src/entry/web";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { itemDeliveryTurn } from "../../../whatsapp/neo-commerce/src/item-delivery-turn";
import type { WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";
import { insertFixtureUser } from "./canonical-participant-fixture";
import { approvePersonalItem } from "./personal-approval-fixture";

const alias = "a".repeat(32);
const buyerPhone = "+2348000000401";
const ownerPhone = "+2348000000402";
const strangerPhone = "+2348000000403";

test("two signed-in people take an accepted price through a test delivery and cancel it", async t => {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: "neo_test_" + randomUUID().replaceAll("-", ""), dropSchemaOnClose: true });
  t.after(() => db.close());
  await runMigrations(db);
  await insertFixtureUser(db, "buyer", buyerPhone);
  await insertFixtureUser(db, "owner", ownerPhone);
  await insertFixtureUser(db, "stranger", strangerPhone);
  const facts = { name: "iPhone 13", priceKobo: 35000000, quantity: 1, condition: "used", area: "Tanke",
    faults: [], acceptsOffers: true, fulfilment: "either", durationDays: 7 };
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
  const site: InterestSite = {
    testDelivery: true,
    routes: [{ routeId: "shop", tenantId: "neo", domain: "commerce", channel: "whatsapp", environment: "test", enabled: true } as ChannelRoute],
    delivery: { deliver: async message => { codes.set(message.phoneNumber, message.code); } },
    links: {
      lookupPublicReference: async () => "listing",
      resolvePublicItem: async () => ({ reference: "listing", version: 1 }),
    },
  };
  const server = createAppServer({ db, env, itemInterest: site });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;

  // The posted fields of the form whose button has this label.
  const formFor = (html: string, label: string) => {
    const found = html.split("<form ").slice(1).map(part => part.split("</form>")[0]).find(part => part.includes(`>${label}</button>`));
    assert.ok(found, `no "${label}" form`);
    return { action: /action="([^"]+)"/.exec(found)![1].replaceAll("&amp;", "&"),
      body: new URLSearchParams([...found.matchAll(/name="(state|csrf)" value="([^"]+)"/g)].map(m => [m[1], m[2]])) };
  };
  async function person(phone: string) {
    let cookie = "";
    const get = async (path: string) => {
      const response = await fetch(base + path, { headers: { cookie } });
      cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
      return { status: response.status, html: await response.text() };
    };
    const press = async (html: string, label: string, fields: Record<string, string> = {}, extra: Record<string, string> = {}) => {
      const { action, body } = formFor(html, label);
      for (const [name, value] of Object.entries(fields)) body.set(name, value);
      const response = await fetch(base + action, { method: "POST", redirect: "manual", body,
        headers: { cookie, origin: env.APP_URL!, "content-type": "application/x-www-form-urlencoded", ...extra } });
      cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
      if (response.status !== 303) return { status: response.status, html: await response.text() };
      return get(response.headers.get("location")!);
    };
    const start = await get(`/interest?alias=${alias}&version=1`);
    const code = await press(start.html, "Get a code", { phone });
    await press(code.html, "Sign in", { code: codes.get(phone)! });
    return { get, press };
  }
  const buyer = await person(buyerPhone);
  const owner = await person(ownerPhone);
  const stranger = await person(strangerPhone);

  // #960: the buyer offers, the owner accepts.
  let shown = await buyer.get(`/interest?alias=${alias}&version=1`);
  shown = await buyer.press(shown.html, "Make an offer", { amount: "330000" });
  await buyer.press(shown.html, "Confirm");
  const { id: exchangeId } = (await db.queryOne<{ id: string }>("SELECT id FROM item_interests"))!;
  const route = { tenantId: "neo", routeId: "shop", domain: "commerce", channel: "whatsapp", enabled: true };
  const ask = () => itemDeliveryTurn(db, { messageType: "text", body: "Can you deliver it to me?", fromPhoneNumber: buyerPhone,
    channelRoute: route } as WhatsAppInboundWebhookEvent, "buyer", new Date().toISOString(), { deliveryUrl: env.APP_URL! });
  assert.match((await ask()).replyText, /after you and the owner both agree/);
  const path = `/interest/delivery?conversation=${exchangeId}`;
  assert.equal((await buyer.get(path)).status, 404);
  shown = await owner.get(`/interest?conversation=${exchangeId}`);
  shown = await owner.press(shown.html, "Agree to discuss");
  await owner.press(shown.html, "Confirm");
  assert.ok((await ask()).replyText.includes(env.APP_URL + path));

  // Signed out, another person, another environment and a forged origin get nothing.
  assert.equal((await fetch(base + path)).status, 401);
  assert.equal((await stranger.get(path)).status, 404);
  for (const [other, composed] of [[{ ...env, APP_ENV: "staging" as const }, site], [{ ...env, APP_ENV: "production" as const }, site],
    [{ ...env, MOCK_WHATSAPP_PROVIDER: false }, site], [env, { ...site, testDelivery: false }]] as const) {
    const absent = await webResponseForRequest(db, other, "GET", path);
    assert.equal((await webResponseForRequest(db, other, "GET", path, undefined, { itemInterest: composed }))?.status, absent?.status);
  }

  shown = await buyer.get(path);
  assert.equal((await buyer.press(shown.html, "Save delivery terms", {}, { origin: "https://example.invalid" })).status, 404);
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  await buyer.press(shown.html, "Save delivery terms", { payer: "buyer", lengthCm: "20", widthCm: "10", heightCm: "5",
    weightGrams: "500", collectAfter: `${day}T10:00`, collectBefore: `${day}T16:00` });
  shown = await buyer.get(path);
  assert.match(shown.html, /Agreed item price ₦330,000/);
  // Times read back as they were typed, not as stored in UTC.
  assert.match(shown.html, /Collect [^.<]*10:00 to [^.<]*16:00 \(Nigeria time\)/);
  await buyer.press(shown.html, "Save my address", { area: "Tanke", contact: buyerPhone, address: "Buyer secret hostel", directions: "Gate" });
  shown = await owner.get(path);
  assert.ok(!shown.html.includes("Buyer secret hostel"));
  shown = await owner.press(shown.html, "Save my address", { area: "Sango", contact: ownerPhone, address: "Owner secret house", directions: "Blue" });
  shown = await owner.press(shown.html, "Review and approve these details");
  shown = await owner.press(shown.html, "Confirm");
  assert.match(shown.html, /Waiting for the other person/);
  shown = await buyer.get(path);
  assert.ok(!shown.html.includes("Owner secret house"));
  shown = await buyer.press(shown.html, "Review and approve these details");
  shown = await buyer.press(shown.html, "Confirm");
  shown = await buyer.press(shown.html, "Get test prices");
  assert.match(shown.html, /₦2,000/);
  shown = await buyer.press(shown.html, "Approve this price");
  await buyer.press(shown.html, "Confirm");
  shown = await owner.get(path);
  shown = await owner.press(shown.html, "Approve this price");
  shown = await owner.press(shown.html, "Confirm");
  const review = await owner.press(shown.html, "Book test delivery");
  assert.equal((await db.query("SELECT 1 FROM personal_delivery_attempts")).length, 0);
  shown = await owner.press(review.html, "Confirm");
  assert.match(shown.html, /Status: booked/);
  assert.match((await owner.press(review.html, "Confirm")).html, /Status: booked/);
  assert.equal((await db.query("SELECT 1 FROM personal_delivery_attempts")).length, 1);

  // A restart between confirming and hearing back: the worker pass asks again and does not book twice.
  await db.execute("UPDATE personal_delivery_attempts SET state='started', courier_reference=NULL, tracking_status=NULL");
  await runSandboxDeliveries(db, env.AUTH_SESSION_SECRET!);
  assert.equal((await db.queryOne<{ state: string }>("SELECT state FROM personal_delivery_attempts"))!.state, "booked");

  shown = await buyer.get(path);
  shown = await buyer.press(shown.html, "Cancel test delivery");
  assert.match(shown.html, /Get test prices|Parcel and collection/);
  assert.equal((await db.queryOne<{ state: string }>("SELECT state FROM personal_delivery_attempts"))!.state, "cancelled");

  // Forms belong to the arrangement they were shown for. Replaying one after Stop changes nothing newer.
  const beforeStop = (await buyer.get(path)).html;
  await buyer.press(beforeStop, "Stop arranging delivery");
  // An old page posted before anyone reopens delivery is refused and starts nothing.
  const openRows = async () => (await db.query("SELECT 1 FROM personal_delivery_arrangements WHERE state='open'")).length;
  const rows = async () => (await db.query("SELECT 1 FROM personal_delivery_arrangements")).length;
  const stopped = await rows();
  assert.equal((await buyer.press(beforeStop, "Save my address",
    { area: "Tanke", contact: buyerPhone, address: "Stale hostel", directions: "Gate" })).status, 409);
  assert.deepEqual([await openRows(), await rows()], [0, stopped]);
  // Opening the page again is how delivery starts again.
  const later = await buyer.get(path);
  assert.equal(await openRows(), 1);
  await buyer.press(later.html, "Save my address", { area: "Tanke", contact: buyerPhone, address: "Newer hostel", directions: "Gate" });
  await buyer.press(beforeStop, "Stop arranging delivery");
  assert.match((await buyer.get(path)).html, /Newer hostel/);
  assert.equal((await buyer.press(beforeStop, "Save my address",
    { area: "Tanke", contact: buyerPhone, address: "Stale hostel", directions: "Gate" })).status, 409);
  assert.match((await buyer.get(path)).html, /Newer hostel/);
  shown = await buyer.get(path);

  // A connection agreed without a price: the listed price is not an agreement, so nothing can be set up from it.
  const open = shown.html;
  await db.execute("UPDATE item_proposals SET amount_kobo=NULL");
  shown = await buyer.get(path);
  assert.match(shown.html, /No price was agreed/);
  assert.ok(!shown.html.includes("Save delivery terms") && !shown.html.includes("350,000"));
  shown = await buyer.press(open, "Save delivery terms", { payer: "buyer", lengthCm: "30", widthCm: "10", heightCm: "5",
    weightGrams: "500", collectAfter: `${day}T10:00`, collectBefore: `${day}T16:00` });
  assert.equal(shown.status, 409);
  assert.match(shown.html, /No price was agreed/);
  assert.equal((await db.query("SELECT 1 FROM orders")).length, 0);
});
