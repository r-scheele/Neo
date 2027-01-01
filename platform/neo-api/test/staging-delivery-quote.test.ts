import "./support/block-network";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { neoProgrammeFormProof } from "../src/entry/neo-programme-session";
import { maskNeoWebCsrf } from "../src/entry/neo-web-csrf";
import { stagingPersonalItems } from "../src/entry/staging-personal-items";
import { webResponseForRequest } from "../src/entry/web";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { insertFixtureUser } from "./canonical-participant-fixture";
import { approvePersonalItem } from "./personal-approval-fixture";

test("staging offers only a private simulated quote after both participants approve", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  const secret = randomUUID(), origin = "https://stage.example.test";
  const phones = ["+2348000000401", "+2348000000402", "+2348000000403"];
  const env = { APP_ENV: "staging", APP_URL: origin, AUTH_SESSION_SECRET: secret, MOCK_WHATSAPP_PROVIDER: false,
    STAGING_PERSONAL_ITEMS_ENABLED: true, STAGING_OWNER_AUTH_TEMPLATE: "auth:en", STAGING_ALLOWED_RECIPIENT_PHONES: phones } as RuntimeEnv;
  const route = { tenantId: "neo", routeId: "shop", domain: "commerce", channel: "whatsapp", environment: "staging", enabled: true } as ChannelRoute;
  const provider: WhatsAppProvider = { name: "meta", verifyWebhookSignature: () => false,
    parseInboundWebhook: () => assert.fail(), sendMessage: () => assert.fail("No external messages") };
  const site = stagingPersonalItems({ env, routes: [route], providers: new Map([["shop", provider]]), onDeliveryFailure: () => assert.fail() })!.itemInterest;
  const tokens = ["buyer", "owner", "stranger"].map(() => randomBytes(32).toString("base64url"));
  for (const [i, user] of ["buyer", "owner", "stranger"].entries()) {
    await insertFixtureUser(db, user, phones[i]);
    await db.execute(`INSERT INTO item_interest_sessions(id,tenant_id,route_id,purpose,user_id,canonical_phone,token_digest,expires_at,created_at)
      VALUES ($1,'neo','shop','item_interest',$1,$2,$3,clock_timestamp()+interval '1 hour',clock_timestamp())`,
      [user, phones[i], createHash("sha256").update(tokens[i]).digest("hex")]);
  }
  const facts = { name: "iPhone 13", priceKobo: 35000000, quantity: 1, condition: "used", area: "Tanke",
    faults: [], acceptsOffers: true, fulfilment: "either", durationDays: 7 };
  await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,web_facts,expires_at)
    VALUES ('listing','owner','published',$1,$1,clock_timestamp()+interval '1 day')`, [JSON.stringify(facts)]);
  await approvePersonalItem(db, "listing", facts, "neo", 1);
  const id = randomUUID();
  await db.execute(`INSERT INTO item_interests(id,tenant_id,buyer_id,owner_id,reference,listing_version,revision,state,expires_at)
    VALUES ($1,'neo','buyer','owner','listing',1,1,'pending',clock_timestamp()+interval '1 day')`, [id]);
  await db.execute("INSERT INTO item_proposals(exchange_id,revision,sender_id,recipient_id) VALUES ($1,1,'buyer','owner')", [id]);
  const conversation = "/interest?conversation=" + id, path = "/interest/delivery?conversation=" + id;
  const call = (i: number, url: string, body?: URLSearchParams, runtime = env) =>
    webResponseForRequest(db, runtime, body ? "POST" : "GET", url, body?.toString(),
      { itemInterest: site, origin, contentType: "application/x-www-form-urlencoded", cookie: "neo_interest=" + tokens[i] });
  const get = async (i: number, url = path) => {
    const result = await call(i, url);
    assert.equal(result?.status, 200);
    return String(result!.body);
  };
  const press = async (i: number, html: string, label: string, fields: Record<string,string> = {}) => {
    const form = html.split("<form ").map(s => s.split("</form>")[0]).find(s => s.includes(">" + label + "</button>"));
    assert.ok(form, label);
    const body = new URLSearchParams(fields);
    for (const [, key, value] of form.matchAll(/name="(state|csrf)" value="([^"]+)"/g)) body.set(key, value);
    const result = await call(i, "/interest/delivery", body);
    if (result?.status === 303) return get(i);
    assert.equal(result?.status, 200, label);
    return String(result!.body);
  };
  assert.ok(!(await get(0, conversation)).includes(path));
  assert.equal((await call(0, path))?.status, 404);
  await db.execute("UPDATE item_interests SET state='accepted' WHERE id=$1", [id]);
  assert.ok(!(await get(0, conversation)).includes(path));
  await db.execute("UPDATE item_proposals SET decision='accepted', amount_kobo=33000000 WHERE exchange_id=$1", [id]);
  for (const i of [0, 1]) assert.ok((await get(i, conversation)).includes('href="' + path + '"'));
  assert.equal((await call(2, path))?.status, 404);
  assert.notEqual((await call(0, path, undefined, { ...env, APP_ENV: "production" }))?.status, 200);
  const day = new Date(Date.now() + 172800000).toISOString().slice(0, 10);
  const terms = await press(0, await get(0), "Save delivery terms", { payer: "buyer", lengthCm: "20", widthCm: "10",
    heightCm: "5", weightGrams: "500", collectAfter: day + "T10:00", collectBefore: day + "T16:00" });
  assert.match(terms, /Agreed item price ₦330,000/);
  const point = (i: number) => ({ area: "Area" + i, contact: phones[i], address: "Private" + i, directions: "Gate" + i });
  await press(0, terms, "Save my address", point(0));
  const owner = await press(1, await get(1), "Save my address", point(1));
  assert.doesNotMatch(owner, /Private0|Gate0|Area0|2348000000401/);
  const approve = async (i: number) => {
    const review = await press(i, await get(i), "Review and approve these details");
    assert.doesNotMatch(review, /Private|Gate[01]|Area[01]|234800000040[12]/);
    return press(i, review, "Confirm");
  };
  const waiting = await approve(1);
  assert.match(waiting, /Waiting for the other person/);
  assert.doesNotMatch(waiting, /Get simulated quote/);
  const ready = await approve(0);
  assert.doesNotMatch(ready, /Private1|Gate1|Area1|2348000000402/);
  const quote = await press(0, ready, "Get simulated quote");
  assert.match(quote, /₦2,000/);
  assert.match(quote, /₦332,000/);
  for (const html of [quote, await get(1)]) {
    assert.match(html, /Simulated delivery quote/);
    assert.doesNotMatch(html, /Approve this price|Book test delivery|Cancel test delivery/);
  }
  const arrangement = await db.queryOne<{ id: string; revision: number }>("SELECT id, revision FROM personal_delivery_arrangements");
  for (const action of ["review-booking", "confirm-booking", "review-dispatch", "confirm-dispatch", "cancel"]) {
    const state = Buffer.from(JSON.stringify({ action, exchangeId: id, arrangementId: arrangement!.id, revision: arrangement!.revision,
      quoteId: randomUUID(), token: randomUUID(), reference: randomUUID() })).toString("base64url");
    const csrf = maskNeoWebCsrf(neoProgrammeFormProof(secret, ["personal-delivery", "neo", "shop", tokens[1], state]));
    assert.equal((await call(1, "/interest/delivery", new URLSearchParams({ state, csrf })))?.status, 404, action);
  }
  assert.deepEqual(await db.query("SELECT 1 FROM personal_delivery_attempts"), []);
  assert.deepEqual(await db.query("SELECT 1 FROM personal_delivery_decisions WHERE action <> 'quote'"), []);
  await press(1, await get(1), "Save my address", { ...point(1), address: "Changed" });
  assert.doesNotMatch(await get(0), /₦2,000|Get simulated quote/);
  phones.shift();
  assert.equal((await call(0, path))?.status, 404);
});
