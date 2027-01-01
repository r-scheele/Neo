import "./support/block-network";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { createHmac, randomUUID } from "node:crypto";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";
import { approvePersonalItem } from "./personal-approval-fixture";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { setStagingReviewerGrant } from "../src/commerce/personal-review-grants";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createUser } from "../src/commerce/commerce";
import { createSubmission, decideReview, readSubmission, requestReview } from "../src/commerce/owner-publication";
import { getPublicPersonalItem } from "../src/commerce/personal-items";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";
import { request } from "node:http";
import type { Server } from "node:http";
import test from "node:test";

import { createOrResumeHomesListingDraft } from "../src/homes/homes-listings";
import { HOMES_MOBILE_DEFAULT_TENANT_ID } from "../src/homes/homes-mobile-auth";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { hasAppliedNotificationStop } from "../src/shared/notifications/preferences";
import { readEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { insertFixtureUser } from "./canonical-participant-fixture";

const TESTER = "+2348000000001";
const OUTSIDER = "+2348000000002";
const TEMPLATE = "neo_owner_auth_v1:en_US";

const source = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map((name) => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging",
  APP_URL: "https://stage.example.test",
  DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing",
  PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
  PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures",
  PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  STAGING_ALLOWED_RECIPIENT_PHONES: TESTER,
  // Allow-listed testers may be messaged before the number has its provider certification.
  CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
  AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
  PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture",
  CLOSED_BETA_PHONE_NUMBERS: TESTER,
  MOCK_WHATSAPP_PROVIDER: "false",
  META_APP_SECRET: "synthetic-app-secret",
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify-token",
  META_CREDENTIAL_VERSION: "meta-staging-fixture",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-access-token",
  META_WHATSAPP_PHONE_NUMBER_ID: "30001",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
  STAGING_PERSONAL_ITEMS_ENABLED: "true",
  STAGING_OWNER_AUTH_TEMPLATE: TEMPLATE,
};

test("the staging switch is off unless set, strict and refused elsewhere", () => {
  const off = readEnv({ ...source, STAGING_PERSONAL_ITEMS_ENABLED: undefined, STAGING_OWNER_AUTH_TEMPLATE: undefined });
  assert.equal(off.STAGING_PERSONAL_ITEMS_ENABLED, false);
  assert.equal(readEnv(source).STAGING_PERSONAL_ITEMS_ENABLED, true);
  for (const [field, change] of [
    ["PUBLIC_WHATSAPP_PHONE_NUMBER", { STAGING_OPEN_ACCESS_ENABLED: "true", PUBLIC_WHATSAPP_PHONE_NUMBER: "" }],
    ["STAGING_OWNER_AUTH_TEMPLATE", { STAGING_OWNER_AUTH_TEMPLATE: "" }],
    ["STAGING_OWNER_AUTH_TEMPLATE", { STAGING_OWNER_AUTH_TEMPLATE: "Not A Template" }],
  ] as const) assert.throws(() => readEnv({ ...source, ...change }), new RegExp(field), field);
  for (const APP_ENV of ["local", "test", "production"]) {
    for (const marker of [{ STAGING_PERSONAL_ITEMS_ENABLED: "true" }, { STAGING_OWNER_AUTH_TEMPLATE: TEMPLATE }]) {
      assert.throws(() => readEnv({ DATABASE_URL: source.DATABASE_URL, APP_ENV, ...marker }), /APP_ENV.*staging|STAGING_/);
    }
  }
});

async function world(t: test.TestContext, change: Record<string, string> = {}) {
  const db = openTestDatabase();
  let active: Server | undefined;
  t.after(async () => {
    if (active) {
      active.closeAllConnections();
      await new Promise<void>(resolve => active!.close(() => resolve()));
    }
    await db.close();
  });
  await runMigrations(db);
  await insertFixtureUser(db, "tester", TESTER);
  await insertFixtureUser(db, "outsider", OUTSIDER);
  const sent = new Array<WhatsAppOutboundMessage>();
  const env = readEnv({ ...source, ...change });
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  const provider: WhatsAppProvider = {
    verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
    name: "meta",
    sendMessage: async (message: WhatsAppOutboundMessage) => { sent.push(message); return { providerMessageId: `wamid.${sent.length}`, status: "accepted" } as never; },
  } as unknown as WhatsAppProvider;
  const server: Server = createAppServer({ db, env, whatsappProvider: provider, workerEnabled: () => change.STAGING_SAVED_REQUESTS_ENABLED === "true" });
  active = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  // A TLS proxy forwards plain HTTP with the public host, as on the deployed server.
  const browser = (host = "stage.example.test", jar = new Map<string, string>()) => {
    const send = (path: string, body?: Record<string, string>) => new Promise<{ status: number; body: string; cookies: string[] }>((resolve, reject) => {
      const data = body && new URLSearchParams(body).toString();
      const outgoing = request({ host: "127.0.0.1", port, path, method: data ? "POST" : "GET", headers: {
        host, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
        ...(data ? { origin: "https://stage.example.test", "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(data) } : {}),
      } }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const cookies = response.headers["set-cookie"] ?? [];
          for (const header of cookies) {
            const [pair] = header.split(";"); const at = pair!.indexOf("=");
            jar.set(pair!.slice(0, at), pair!.slice(at + 1));
          }
          resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString(), cookies });
        });
      });
      outgoing.on("error", reject);
      outgoing.end(data);
    });
    const post = (page: string, action: string, fields: Record<string, string>) => {
      const form = [...page.matchAll(/<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/g)].find((match) => match[1] === action)?.[2];
      assert.ok(form, `no form for ${action}`);
      return send(action, { ...Object.fromEntries([...form.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!])), ...fields });
    };
    return { send, post };
  };
  return { db, sent, browser, env, port };
}

/** Personal selling and buying pages use the one customer-facing name. */
function oneName(body: string) {
  assert.match(body, /<title>Neo \| /);
  assert.doesNotMatch(body, /Neo Commerce(?! Labs)|<small>Commerce<\/small>/);
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

test("an allow-listed tester signs in over the public host with a template code only", async (t) => {
  const { sent, browser } = await world(t);
  const page = browser();
  const start = await page.send("/sell");
  assert.equal(start.status, 200);
  oneName(start.body);
  const code = await page.post(start.body, "/sell/start", { phoneNumber: TESTER });
  assert.equal(code.status, 200);
  await settled();
  assert.equal(sent.length, 1);
  const message = sent[0]!;
  assert.deepEqual([message.toPhoneNumber, message.messageType, message.template?.name, message.template?.languageCode, message.body],
    [TESTER, "template", "neo_owner_auth_v1", "en_US", undefined]);
  const digits = (message.template!.components![0] as { parameters: { text: string }[] }).parameters[0]!.text;
  assert.match(digits, /^\d{6}$/);
  const verified = await page.post(code.body, "/sell/verify", { code: digits });
  assert.equal(verified.status, 303);
  assert.ok(verified.cookies.some((value) => /neo_owner_session=.*HttpOnly; Secure; SameSite=Lax/.test(value)));
  const home = (await page.send("/sell")).body;
  assert.match(home, /Sign out/);
  oneName(home);
});

test("a number outside the allow list gets the same page and no message", async (t) => {
  const { sent, browser } = await world(t);
  const page = browser();
  const code = await page.post((await page.send("/sell")).body, "/sell/start", { phoneNumber: OUTSIDER });
  assert.equal(code.status, 200);
  assert.match(code.body, /Enter your code/);
  await settled();
  assert.deepEqual(sent, []);
});

test("removing a tester from the allow list ends access on the next page", async (t) => {
  const { sent, browser, env } = await world(t);
  const page = browser();
  const code = await page.post((await page.send("/sell")).body, "/sell/start", { phoneNumber: TESTER });
  await settled();
  await page.post(code.body, "/sell/verify", { code: (sent[0]!.template!.components![0] as { parameters: { text: string }[] }).parameters[0]!.text });
  env.STAGING_ALLOWED_RECIPIENT_PHONES!.splice(0, 1, "+2348000000009");
  assert.doesNotMatch((await page.send("/sell")).body, /Sign out/);
});

test("with the switch off there are no owner or item pages", async (t) => {
  const { browser } = await world(t, { STAGING_PERSONAL_ITEMS_ENABLED: "false" });
  const page = browser();
  assert.doesNotMatch((await page.send("/sell")).body, /Sign in to sell/);
  assert.doesNotMatch((await page.send(`/i/${"a".repeat(32)}`)).body, /Listing unavailable|Personal listing/);
  assert.doesNotMatch((await page.send("/interest")).body, /Sign in to connect/);
});

test("the switch serves item pages", async (t) => {
  const { browser } = await world(t);
  const page = browser();
  const missing = await page.send(`/i/${"a".repeat(32)}`);
  assert.equal(missing.status, 404);
  assert.match(missing.body, /unavailable/i);
});

test("buyer sign-in sends a template to a listed tester and refuses every other number", async (t) => {
  const { sent, browser } = await world(t);
  const page = browser();
  const start = await page.send("/interest");
  assert.match(start.body, /Sign in to connect/);
  oneName(start.body);
  const denied = await page.post(start.body, "/interest", { phone: OUTSIDER });
  assert.equal(denied.status, 200);
  assert.match(denied.body, /Enter your code/);
  await settled();
  assert.equal(sent.length, 0);
  assert.equal((await page.post(start.body, "/interest", { phone: TESTER })).status, 200);
  await settled();
  assert.deepEqual(sent.map((message) => [message.toPhoneNumber, message.messageType]), [[TESTER, "template"]]);
});

async function signedText(port: number, text: string, phone = TESTER, timestamp = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "40001", changes: [{ field: "messages",
    value: { messaging_product: "whatsapp", metadata: { phone_number_id: "30001" }, messages: [{ id: "wamid." + randomUUID(),
      timestamp: String(timestamp), from: phone.slice(1), type: "text", text: { body: text } }] } }] }] });
  const signature = "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex");
  const response = await fetch("http://127.0.0.1:" + port + "/webhooks/whatsapp", {
    method: "POST", headers: { "Content-Type": "application/json", "x-hub-signature-256": signature }, body,
  });
  const receipt = await response.text();
  assert.equal(response.status, 200, receipt);
  return (JSON.parse(receipt) as { inboxEventId: string }).inboxEventId;
}

test("a signed late STOP acknowledges the recorded opt-out without enabling late commerce writes", async t => {
  const { db, sent, port } = await world(t, { STAGING_SAVED_REQUESTS_ENABLED: "true" });
  const latest = Math.floor(Date.now() / 1000) - 10;
  const send = async (text: string, timestamp: number) => {
    const start = sent.length;
    const id = await signedText(port, text, TESTER, timestamp);
    for (let i = 0; i < 100 && sent.length === start; i++) await settled();
    const reply = sent[start];
    assert.equal(reply?.toPhoneNumber, TESTER);
    if (timestamp < latest) {
      const event = await db.queryOne("SELECT write_eligible FROM inbox_events WHERE id=$1", [id]);
      assert.equal(event?.write_eligible, 0);
    }
    return reply?.body ?? reply?.interactive?.body ?? "";
  };
  await send("My requests", latest);
  const reply = await send("STOP", latest - 1);
  const preference = await db.queryOne("SELECT opted_out FROM neo_notification_preferences WHERE participant_id='tester'");
  assert.equal(preference?.opted_out, true);
  assert.match(reply, /Proactive notifications are off/);
  assert.doesNotMatch(reply, /confirm again/);
  // A prior opt-out must not count as proof that a second STOP has been processed.
  const before = sent.length;
  await db.withAdvisoryLock(`canonical-participant:${TESTER}`, async () => {
    const pendingId = await signedText(port, "STOP", TESTER, latest - 2);
    assert.equal(await hasAppliedNotificationStop(db, "tester", pendingId), false);
  });
  for (let i = 0; i < 100 && sent.length === before; i++) await settled();
  assert.equal(sent.length, before + 1);
  assert.match(await send("Find me a phone under 350k", latest - 3), /arrived after a newer one/);
  assert.deepEqual(await db.query("SELECT * FROM neo_demand_requests"), []);
});

test("staging rental searches show only public Homes results to a tester on both lists", async t => {
  const { db, sent, port, env } = await world(t, { STAGING_SAVED_REQUESTS_ENABLED: "true" });
  const now = new Date().toISOString();
  for (const [tenantId, rent, phoneNumber] of [
    [HOMES_MOBILE_DEFAULT_TENANT_ID, 45000000, "+2348098000968"],
    ["unrelated", 55000000, "+2348098000969"],
  ] as const) {
    const { listing } = await createOrResumeHomesListingDraft(db, { tenantId, phoneNumber, actorId: phoneNumber,
      conversationIdentity: "homes:" + tenantId, sourceRouteId: "homes-primary", sourceEventId: tenantId, traceId: tenantId, now });
    await db.execute(`UPDATE homes_listings SET status='published', apartment_type='Self-contained', area_label='Tanke',
      rent_minor_units=$1, rent_period='annual', rent_periods_due_upfront=1, fees_confirmed=TRUE, availability_date=$2,
      published_at=$3, expires_at=$4 WHERE id=$5`, [rent, now.slice(0, 10), now, new Date(Date.now() + 86400000).toISOString(), listing.id]);
  }
  const search = "Find me a self-contained apartment around Tanke.";
  await signedText(port, search);
  for (let i = 0; i < 100 && !sent.length; i++) await settled();
  assert.equal(sent[0]?.toPhoneNumber, TESTER);
  const reply = sent[0]?.body ?? sent[0]?.interactive?.body ?? "";
  assert.match(reply, /Self-contained, Tanke.*₦450,000/);
  assert.doesNotMatch(reply, /550,000|234809|homes:|unrelated/);

  for (const list of [env.STAGING_ALLOWED_RECIPIENT_PHONES!, env.CLOSED_BETA_PHONE_NUMBERS!]) {
    list.splice(0, 1, OUTSIDER);
    const id = await signedText(port, search);
    const processed = () => db.queryOne("SELECT id FROM inbox_events WHERE id=$1 AND status='completed'", [id]);
    for (let i = 0; i < 100 && !await processed(); i++) await settled();
    assert.ok(await processed(), "the signed search must finish before checking for a leak");
    const results = await db.query(`SELECT id FROM outbox_commands WHERE canonical_payload_json LIKE '%450,000%'
      OR canonical_payload_json LIKE '%550,000%'`);
    assert.equal(results.length, 1, "only the original allowed search can queue a rental result");
    list.splice(0, 1, TESTER);
  }
  assert.deepEqual(await db.query("SELECT id FROM homes_search_subscriptions"), []);
  assert.deepEqual(await db.query("SELECT * FROM neo_demand_requests"), []);
});

test("staging WhatsApp leads to the approved item and private offer without contact disclosure", async t => {
  const { db, sent, browser, port } = await world(t, {
    STAGING_SAVED_REQUESTS_ENABLED: "true", STAGING_ALLOWED_RECIPIENT_PHONES: TESTER + "," + OUTSIDER,
    CLOSED_BETA_PHONE_NUMBERS: TESTER + "," + OUTSIDER,
  });
  const alias = "c".repeat(32);
  const facts = { name: "iPhone 13", storageGB: 128, priceKobo: 35000000, quantity: 1, condition: "used", area: "Tanke",
    faults: [], acceptsOffers: true, fulfilment: "either", durationDays: 7 };
  await db.execute(`INSERT INTO neo_personal_items(reference,participant_id,state,facts,web_facts,expires_at)
    VALUES ('private-item','outsider','published',$1,$1,clock_timestamp()+interval '1 day')`, [JSON.stringify(facts)]);
  await approvePersonalItem(db, "private-item", facts, "neo", 1);
  await db.execute("INSERT INTO personal_item_links(alias,tenant_id,reference) VALUES ($1,'neo','private-item')", [alias]);
  const inbound = async (text: string, phone = TESTER) => {
    const start = sent.length;
    await signedText(port, text, phone);
    for (let i = 0; i < 100 && sent.length === start; i++) await settled();
    const reply = sent.slice(start).find(m => m.toPhoneNumber === phone && m.messageType !== "template");
    assert.ok(reply, "expected a private reply");
    return reply.body ?? reply.interactive?.body ?? "";
  };
  const query = "Find me a fairly used iPhone 13, 128GB, under 370k around Tanke.";
  const listing = source.APP_URL + "/i/" + alias + "/v/1";
  const found = await inbound(query);
  assert.ok(found.includes(listing), found);
  assert.equal((await browser("wrong.example.test").send("/interest")).status, 404);
  assert.match((await browser().send(new URL(listing).pathname)).body, /Ask to connect/);
  assert.match(await inbound("How much be the last price?"), /Make an offer/);
  const offer = await inbound("Can the owner accept 330k? " + listing);
  const path = "/interest?alias=" + alias + "&version=1";
  assert.ok(offer.includes(source.APP_URL + path), offer);
  assert.doesNotMatch(offer, /330|private-item|234800/);
  assert.deepEqual(await db.query("SELECT * FROM item_interests"), []);
  const buyer = browser();
  const owner = browser();
  const login = async (page: typeof buyer, phone: string, url: string) => {
    const code = await page.post((await page.send(url)).body, "/interest", { phone });
    await settled();
    const message = sent.find(m => m.toPhoneNumber === phone && m.messageType === "template")!;
    const digits = (message.template!.components![0] as { parameters: { text: string }[] }).parameters[0]!.text;
    assert.equal((await page.post(code.body, "/interest", { code: digits })).status, 303);
  };
  await login(buyer, TESTER, path);
  const decide = async (page: typeof buyer, url: string, action: string, fields = {}) => {
    const forms = (await page.send(url)).body.match(/<form [^>]*>[\s\S]*?<\/form>/g) ?? [];
    const selected = forms.find(f => f.includes(">" + action + "</button>"));
    assert.ok(selected, action);
    const review = await page.post(selected, "/interest", fields);
    assert.match(review.body, /₦330,000.00/);
    assert.match((await page.post(review.body, "/interest", {})).body, /Decision saved/);
  };
  await decide(buyer, path, "Make an offer", { amount: "330000" });
  assert.ok((await inbound("My offers", OUTSIDER)).includes(source.APP_URL + "/interest"));
  await login(owner, OUTSIDER, "/interest");
  const detail = (await owner.send("/interest")).body.match(/href="(\/interest\?conversation=[a-f0-9-]+)"/)?.[1];
  assert.ok(detail);
  const ask = "Can you deliver it to me?";
  assert.doesNotMatch(await inbound(ask, OUTSIDER), /conversation=/);
  await decide(owner, detail, "Agree to discuss");
  for (const phone of [OUTSIDER, TESTER]) {
    const reply = await inbound(ask, phone);
    assert.ok(reply.includes(source.APP_URL + detail), reply);
    assert.match(reply, /Simulate delivery quote/);
    assert.match(reply, /Simulation only. No payment, booking or dispatch/);
    assert.doesNotMatch(reply.replace(detail, ""), /agree|330|234800|private-item|iPhone|Tanke|delivery:cancel/i);
  }
  for (const page of [buyer, owner]) {
    const html = (await page.send(detail)).body;
    assert.match(html, /Simulate delivery quote/);
    assert.match(html, /Contact sharing is unavailable/);
    assert.doesNotMatch(html, /234800|Verify a contact|Share contact details/);
  }
  await insertFixtureUser(db, "another-buyer", "+2348000000003");
  const second = randomUUID();
  await db.execute(`INSERT INTO item_interests(id,tenant_id,buyer_id,owner_id,reference,listing_version,revision,state,expires_at)
    VALUES ($1,'neo','another-buyer','outsider','private-item',1,1,'accepted',clock_timestamp()+interval '1 day')`, [second]);
  await db.execute(`INSERT INTO item_proposals(exchange_id,revision,sender_id,recipient_id,amount_kobo,decision)
    VALUES ($1,1,'another-buyer','outsider',32000000,'accepted')`, [second]);
  const ambiguous = await inbound(ask, OUTSIDER);
  assert.ok(ambiguous.includes(source.APP_URL + "/interest"), ambiguous);
  assert.match(ambiguous, /Which conversation/);
  assert.doesNotMatch(ambiguous, /conversation=|320|330/);
  assert.ok((await inbound(ask)).includes(source.APP_URL + detail));
  await db.execute("UPDATE item_interests SET expires_at=clock_timestamp() WHERE id=$1", [second]);
  assert.ok((await inbound(ask, OUTSIDER)).includes(source.APP_URL + detail));
  await db.execute("UPDATE item_proposals SET amount_kobo=NULL WHERE exchange_id=$1", [detail.split("=")[1]]);
  assert.doesNotMatch(await inbound(ask), /conversation=/);
  assert.deepEqual(await db.query("SELECT * FROM personal_delivery_arrangements"), []);
  assert.deepEqual(await db.query("SELECT * FROM personal_delivery_attempts"), []);
  assert.deepEqual(await db.query("SELECT * FROM orders"), []);
});

test("without the tester lane or certification the real send guard sends no code", async (t) => {
  const refused: Record<string, string>[] = [{ CLOSED_BETA_PROVIDER_WRITES_ENABLED: "false" }, { CLOSED_BETA_PHONE_NUMBERS: "+2348000000009" }];
  for (const change of refused) {
    const { sent, browser } = await world(t, change);
    const page = browser();
    const code = await page.post((await page.send("/sell")).body, "/sell/start", { phoneNumber: TESTER });
    assert.match(code.body, /Enter your code/);
    await settled();
    assert.equal(sent.length, 0);
  }
});

const challenges = async (db: Awaited<ReturnType<typeof world>>["db"]) =>
  (await db.queryOne<{ n: number }>("SELECT count(*)::int AS n FROM commerce_web_challenges"))!.n;

test("owner and staff pages answer only on the canonical staging host", async (t) => {
  const { db, sent, browser } = await world(t);
  const jar = new Map<string, string>();
  const start = await browser("stage.example.test", jar).send("/sell");
  const other = browser("other.example.test", jar);
  for (const response of [await other.send("/sell"), await other.send("/sell/items"), await other.send("/admin/personal-items"),
    await other.post(start.body, "/sell/start", { phoneNumber: TESTER })]) {
    assert.deepEqual([response.status, response.body], [404, "Not found."]);
  }
  await settled();
  assert.equal(sent.length, 0);
  assert.equal(await challenges(db), 0);
});

test("owner sign-in stores nothing for an unlisted number and answers like a listed one", async (t) => {
  const { db, sent, browser } = await world(t);
  const page = browser();
  const start = await page.send("/sell");
  const unlisted = await page.post(start.body, "/sell/start", { phoneNumber: OUTSIDER });
  assert.equal(unlisted.status, 200);
  assert.equal(await challenges(db), 0);
  const wrong = await page.post(unlisted.body, "/sell/verify", { code: "000000" });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body, /That code did not work/);
  const listed = await page.post(start.body, "/sell/start", { phoneNumber: TESTER });
  const repeated = await page.post(start.body, "/sell/start", { phoneNumber: TESTER });
  const shape = (body: string) => body.replace(/value="[^"]*"/g, "").replace(/nonce="[^"]*"/g, "");
  for (const response of [listed, repeated]) {
    assert.equal(response.status, 200);
    assert.equal(shape(response.body), shape(unlisted.body));
  }
  await settled();
  assert.equal(sent.length, 1);
  assert.equal(await challenges(db), 1);
});

test("a super admin gives and removes review access on the staging host", async (t) => {
  const { db, browser, port } = await world(t);
  const phone = "+2348000000003";
  const admin = await createUser(db, { phoneNumber: phone, roles: ["super_admin"] });
  const session = await verifyAdminAuthChallenge(db, (await createAdminAuthChallenge(db, phone)).token);
  const [name, value] = adminSessionCookie(session, source.AUTH_SESSION_SECRET).split(";")[0]!.split("=") as [string, string];
  const seller = canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "commerce-primary" }, OUTSIDER)!;
  const reference = await db.transaction((tx) => createSubmission(tx, seller, "outsider", "grant-item", {
    name: "Trainers", condition: "used", area: "Tanke", priceKobo: 2500000, quantity: 1, acceptsOffers: false,
    fulfilment: "pickup", durationDays: 30, faults: [],
  }));
  await requestReview(db, "outsider", reference, (await readSubmission(db, "outsider", reference)).revision, true);

  const queuePath = "/admin/personal-items", access = "/admin/personal-items/access";
  const jar = new Map([[name, value]]);
  const staff = browser("stage.example.test", jar);
  assert.equal((await browser().send(access)).status, 403);
  assert.equal((await browser("other.example.test", jar).send(access)).status, 404);
  const empty = (await staff.send(queuePath)).body;
  assert.match(empty, /Nothing to review/);
  assert.ok(empty.includes(`href="${access}"`));

  const page = (await staff.send(access)).body;
  assert.match(page, /ending 0003/);
  assert.doesNotMatch(page, /8000000003/);
  assert.equal((await staff.post(page, access, { csrf: "0".repeat(64) })).status, 403);
  const crossSite = await new Promise<number>((resolve, reject) => {
    const body = new URLSearchParams({ csrf: "0".repeat(64), userId: admin.id, action: "grant" }).toString();
    const outgoing = request({ host: "127.0.0.1", port, path: access, method: "POST", headers: { host: "stage.example.test",
      origin: "https://evil.example.test", cookie: `${name}=${value}`, "content-type": "application/x-www-form-urlencoded",
      "content-length": Buffer.byteLength(body) } }, (response) => { response.resume(); resolve(response.statusCode!); });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
  assert.equal(crossSite, 403);
  assert.deepEqual(await db.query("SELECT * FROM personal_review_grants"), []);

  assert.equal((await staff.post(page, access, {})).status, 303);
  const queue = (await staff.send(queuePath)).body;
  assert.match(queue, /Trainers/);
  assert.equal(await getPublicPersonalItem(db, reference), undefined);

  assert.equal((await staff.post((await staff.send(access)).body, access, {})).status, 303);
  assert.match((await staff.send(queuePath)).body, /Nothing to review/);
  assert.equal((await staff.post(queue, queuePath, { decision: "approved", reason: "" })).status, 403);

  assert.equal((await staff.post((await staff.send(access)).body, access, {})).status, 303);
  assert.equal((await staff.post((await staff.send(queuePath)).body, queuePath, { decision: "approved", reason: "" })).status, 303);
  assert.equal((await readSubmission(db, "outsider", reference)).review!.decision, "approved");
  assert.equal(await getPublicPersonalItem(db, reference), undefined);
  assert.deepEqual((await db.query<{ action: string }>(
    "SELECT action FROM audit_logs WHERE entity_type='personal_review_grant' ORDER BY id")).map((row) => row.action),
  ["personal_review_grant.granted", "personal_review_grant.revoked", "personal_review_grant.granted"]);
});

for (const path of ["/sell", "/interest"]) {
  test(path + " inbound proof binds the sender, tenant, browser and one use", async t => {
    const { db, sent, port, browser } = await world(t, {
      STAGING_OPEN_ACCESS_ENABLED: "true", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348012345678",
    });
    const table = path === "/sell" ? "commerce_web" : "item_interest";
    const jar = new Map<string, string>();
    const page = browser(undefined, jar);
    const start = async (phone: string) => {
      const initial = await page.send(path);
      const result = path === "/sell" ? await page.post(initial.body, "/sell/start", { phoneNumber: phone })
        : await page.post(initial.body, path, { phone });
      assert.equal(result.status, 200);
      assert.doesNotMatch(result.body, /continue#|name="code"|Enter your code/);
      const proof = result.body.match(/<code>(Sign in to Neo: [\w.-]+)<\/code>/)?.[1];
      assert.ok(proof);
      return proof;
    };
    await start("+2348000000009");
    const proof = await start(OUTSIDER);
    assert.equal(await start(OUTSIDER), proof);
    assert.equal(sent.length, 0);
    const id = proof.split(": ")[1]!.split(".")[0]!;
    const receive = async (phone: string, forwarded = false, eventId = randomUUID()) => {
      const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "40001", changes: [{ field: "messages",
        value: { metadata: { phone_number_id: "30001" }, messages: [{ id: "wamid." + eventId, from: phone.slice(1),
          type: "text", text: { body: proof }, context: forwarded ? { forwarded: true } : undefined }] } }] }] });
      const signature = "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex");
      const response = await fetch("http://127.0.0.1:" + port + "/webhooks/whatsapp", {
        method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body,
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, ignored: true });
    };
    await receive(TESTER);
    await receive(OUTSIDER, true);
    assert.deepEqual(await db.query("SELECT id FROM " + table + "_challenges"), []);
    assert.equal(sent.length, 0);
    const event = randomUUID();
    await Promise.all([receive(OUTSIDER, false, event), receive(OUTSIDER, false, event)]);
    await receive(OUTSIDER);
    assert.deepEqual(sent.map(m => [m.toPhoneNumber, m.messageType]), [[OUTSIDER, "text"]]);
    const tenant = (value: string) => db.execute("UPDATE " + table + "_challenges SET tenant_id=$1 WHERE id=$2", [value, id]);
    const finish = path + "/continue";
    const link = sent[0]!.body?.split(source.APP_URL + finish + "#")[1];
    assert.ok(link && link.startsWith(id + "."));
    const stranger = browser();
    assert.equal((await stranger.send(finish)).status, 403);
    const form = (await page.send(finish)).body;
    const replay = browser(undefined, new Map(jar));
    await tenant("other");
    assert.equal((await page.post(form, finish, { link })).status, 400);
    await tenant("neo");
    assert.ok(!form.includes(link));
    assert.equal((await stranger.post(form, finish, { link })).status, 403);
    assert.equal((await page.post(form, finish, { csrf: "invalid", link })).status, 403);
    assert.deepEqual(await db.query("SELECT user_id FROM " + table + "_sessions"), []);
    assert.equal((await page.post(form, finish, { link })).status, 303);
    assert.match((await page.send(path)).body, /Sign out/);
    assert.equal((await replay.post(form, finish, { link })).status, 400);
    assert.doesNotMatch((await stranger.send(path)).body, /Sign out/);
    await receive(OUTSIDER);
    assert.equal(sent.length, 1);
    assert.deepEqual(await db.query("SELECT user_id FROM " + table + "_sessions"), [{ user_id: "outsider" }]);
    assert.deepEqual(await db.query("SELECT 1 FROM inbox_events UNION ALL SELECT 1 FROM outbox_commands"), []);
  });
}

test("open staging keeps a signed-in owner's listing photo in isolated storage, privately and within limits", async t => {
  const root = await mkdtemp(join(tmpdir(), "neo-listing-photo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#135048" } }).png().toBuffer();
  const stored = async () => (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  // Each world has its own database, so the two settings cannot borrow each other's rows.
  async function upload(change: Record<string, string>) {
    const w = await world(t, { STAGING_OPEN_ACCESS_ENABLED: "true", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348012345678",
      MOCK_UPLOAD_PROVIDER: "false", UPLOAD_PROVIDER: "local", PRIVATE_UPLOAD_DIR: root, ...change });
    const signIn = async (phone: string) => {
      const jar = new Map<string, string>();
      const page = w.browser(undefined, jar);
      const started = await page.post((await page.send("/sell")).body, "/sell/start", { phoneNumber: phone });
      const proof = started.body.match(/<code>(Sign in to Neo: [\w.-]+)<\/code>/)![1]!;
      const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "40001", changes: [{ field: "messages",
        value: { metadata: { phone_number_id: "30001" }, messages: [{ id: "wamid." + randomUUID(), from: phone.slice(1), type: "text", text: { body: proof } }] } }] }] });
      const signature = "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex");
      await fetch(`http://127.0.0.1:${w.port}/webhooks/whatsapp`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body });
      const link = w.sent.at(-1)!.body!.split(source.APP_URL + "/sell/continue#")[1]!.split(/\s/)[0]!;
      assert.equal((await page.post((await page.send("/sell/continue")).body, "/sell/continue", { link })).status, 303);
      return { page, jar };
    };
    const owner = await signIn(TESTER);
    const other = await signIn(OUTSIDER);
    assert.equal((await owner.page.post((await owner.page.send("/sell")).body, "/sell/items",
      { name: "Trainers", condition: "used", area: "Tanke", price: "25000", quantity: "1", offers: "no", fulfilment: "pickup", days: "30" })).status, 303);
    const { reference } = (await w.db.queryOne<{ reference: string }>("SELECT reference FROM neo_personal_items"))!;
    const path = "/sell/items/" + reference;
    const formProof = /"x-neo-form-proof": "([^"]+)"/.exec((await owner.page.send(path)).body)![1]!;
    // The deployed proxy forwards the public host over plain HTTP.
    let answer = "";
    const media = (data: Buffer, type: string, jar = owner.jar) => new Promise<number>((resolve, reject) => {
      const outgoing = request({ host: "127.0.0.1", port: w.port, path: path + "/media", method: "POST", headers: {
        host: "stage.example.test", origin: source.APP_URL, "content-type": type, "content-length": data.length, "x-neo-form-proof": formProof,
        cookie: [...jar].map(([key, value]) => `${key}=${value}`).join("; ") } }, response => {
          answer = "";
          response.setEncoding("utf8").on("data", chunk => { answer += chunk; });
          response.on("end", () => resolve(response.statusCode!));
        });
      outgoing.on("error", reject);
      outgoing.end(data);
    });
    return { w, owner, other, path, media, answer: () => answer };
  }
  const rows = (db: Awaited<ReturnType<typeof world>>["db"]) => db.query<{ owner_user_id: string; purpose: string; storage_key: string }>(
    "SELECT owner_user_id, purpose, storage_key FROM private_uploads");

  // A bucket or disk that production also names is refused at startup; this is the storage rule's other condition.
  const refused = await upload({ CLOSED_BETA_PROVIDER_WRITES_ENABLED: "false" });
  assert.equal(await refused.media(png, "image/png"), 503, "provider writes off");
  assert.equal(refused.answer(), "Photos cannot be added right now. Your item is saved. Try again later, or continue without photos.");
  assert.deepEqual([await rows(refused.w.db), (await stored()).length], [[], 0]);
  assert.deepEqual(await refused.w.db.query("SELECT id FROM personal_web_upload_intents"), [], "nothing counts against the photo limit");
  // The page shows that reason, not advice to change a photo that was fine.
  assert.match((await refused.owner.page.send(refused.path)).body, /503: "Photos cannot be added right now\./);

  const { w, owner, other, path, media } = await upload({});
  assert.notEqual(await media(png, "image/png", new Map()), 204, "signed out");
  assert.notEqual(await media(png, "image/png", other.jar), 204, "another owner");
  assert.notEqual(await media(png, "image/gif"), 204, "type");
  assert.notEqual(await media(Buffer.from("not a picture"), "image/png"), 204, "content");
  assert.notEqual(await media(Buffer.alloc(6_000_000), "image/png"), 204, "size");
  assert.deepEqual([await rows(w.db), (await stored()).length], [[], 0]);

  assert.equal(await media(png, "image/png"), 204);
  const saved = await rows(w.db);
  assert.deepEqual(saved.map(row => [row.owner_user_id, row.purpose]), [["tester", "seller_product_image"], ["tester", "seller_product_image"]]);
  for (const row of saved) assert.match(row.storage_key, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  assert.equal((await stored()).length, 2);
  assert.equal((await owner.page.send(path + "/photo/0")).status, 200);
  assert.notEqual((await other.page.send(path + "/photo/0")).status, 200);
  assert.notEqual((await w.browser().send(path + "/photo/0")).status, 200);
});

const REVIEWER = OUTSIDER;
const OPEN = { STAGING_OPEN_ACCESS_ENABLED: "true", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348012345678" };

/** A submitter with a photo waiting for review, and the named reviewer signing in the way staging does. */
async function reviewWorld(t: test.TestContext, change: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "neo-review-photo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const w = await world(t, { ...OPEN, MOCK_UPLOAD_PROVIDER: "false", UPLOAD_PROVIDER: "local", PRIVATE_UPLOAD_DIR: root,
    STAGING_PERSONAL_REVIEWER_USER_ID: "outsider", ...change });
  const signIn = async (phone: string, jar = new Map<string, string>()) => {
    // The issuance limit is per number. It is not what these tests are about.
    await w.db.execute("UPDATE commerce_web_challenges SET created_at = created_at - interval '1 day'");
    const page = w.browser(undefined, jar);
    const started = await page.post((await page.send("/sell")).body, "/sell/start", { phoneNumber: phone });
    const proof = started.body.match(/<code>(Sign in to Neo: [\w.-]+)<\/code>/)![1]!;
    const before = w.sent.length;
    await signedText(w.port, proof, phone);
    for (let i = 0; i < 100 && w.sent.length === before; i++) await settled();
    const link = w.sent.at(-1)!.body!.split(source.APP_URL + "/sell/continue#")[1]!.split(/\s/)[0]!;
    assert.equal((await page.post((await page.send("/sell/continue")).body, "/sell/continue", { link })).status, 303);
    return { page, jar };
  };
  const submitter = await signIn(TESTER);
  assert.equal((await submitter.page.post((await submitter.page.send("/sell")).body, "/sell/items",
    { name: "Trainers", condition: "used", area: "Tanke", price: "25000", quantity: "1", offers: "no", fulfilment: "pickup", days: "30" })).status, 303);
  const { reference } = (await w.db.queryOne<{ reference: string }>("SELECT reference FROM neo_personal_items"))!;
  const path = "/sell/items/" + reference;
  assert.equal((await submitter.page.post((await submitter.page.send(path)).body, path + "/no-faults", {})).status, 303);
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#135048" } }).png().toBuffer();
  const formProof = /"x-neo-form-proof": "([^"]+)"/.exec((await submitter.page.send(path)).body)![1]!;
  await new Promise<void>((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port: w.port, path: path + "/media", method: "POST", headers: {
      host: "stage.example.test", origin: source.APP_URL, "content-type": "image/png", "content-length": png.length,
      "x-neo-form-proof": formProof, cookie: [...submitter.jar].map(([k, v]) => `${k}=${v}`).join("; ") } },
    response => { response.resume(); response.on("end", () => { assert.equal(response.statusCode, 204); resolve(); }); });
    outgoing.on("error", reject);
    outgoing.end(png);
  });
  const { revision } = (await w.db.queryOne<{ revision: number }>("SELECT revision FROM personal_web_submissions"))!;
  await w.db.transaction(tx => requestReview(tx, "tester", reference, revision, false));
  const review = (await w.db.queryOne<{ id: string; photo: string }>("SELECT id, media_ids->>0 AS photo FROM personal_web_reviews"))!;
  const grant = (action: "grant" | "revoke") => setStagingReviewerGrant(w.db, w.env, { tenantId: "neo", action });
  const decision = async () => (await w.db.queryOne<{ decision: string }>("SELECT decision FROM personal_web_reviews"))!.decision;
  return { ...w, signIn, submitter, reference, review, grant, decision, photoPath: `/sell/review/media/${review.photo}` };
}

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof reviewWorld>>["signIn"]>>["page"];
const approve = { decision: "approved", reason: "" };
/** Nothing to see, no photo, and a form kept from earlier changes nothing. */
async function refused(w: Awaited<ReturnType<typeof reviewWorld>>, page: Page, kept?: string) {
  const queue = await page.send("/sell/review");
  assert.equal(queue.status, 403);
  assert.doesNotMatch(queue.body, /Trainers/);
  assert.equal((await page.send(w.photoPath)).status, 403);
  assert.equal((await page.send("/sell/review/approved/2")).status, 403);
  if (kept) assert.equal((await page.post(kept, "/sell/review", approve)).status, 403);
  assert.equal(await w.decision(), "pending");
}

test("the named staging reviewer needs a sign-in verified after the current grant, and loses it on revoke and regrant", async t => {
  const w = await reviewWorld(t);
  const early = await w.signIn(REVIEWER);
  await refused(w, early.page);
  await w.grant("grant");
  // The session that existed before the grant is never elevated.
  await refused(w, early.page);

  const first = await w.signIn(REVIEWER);
  const queue = await first.page.send("/sell/review");
  assert.equal(queue.status, 200);
  assert.match(queue.body, /Trainers/);
  assert.doesNotMatch(queue.body, /Reviewer access|\/admin\//);
  assert.equal((await first.page.send(w.photoPath)).status, 200);
  // No admin session and no grant management come with it.
  assert.equal((await first.page.send("/admin/personal-items")).status, 403);
  assert.equal((await first.page.send("/admin/personal-items/access")).status, 403);
  assert.notEqual((await first.page.send("/sell/review/access")).status, 200);
  assert.equal(await w.db.queryOne("SELECT 1 FROM admin_sessions"), undefined);

  await w.grant("revoke");
  await refused(w, first.page, queue.body);
  await w.grant("grant");
  await refused(w, first.page, queue.body);
  const second = await w.signIn(REVIEWER);
  // A form made under the earlier grant is stale even with a new sign-in.
  assert.equal((await second.page.post(queue.body, "/sell/review", approve)).status, 403);
  assert.equal(await w.decision(), "pending");

  // Signing out ends it, even with the old cookie kept, and signing in again restores it.
  const current = (await second.page.send("/sell/review")).body;
  const copy = w.browser(undefined, new Map(second.jar));
  await second.page.post((await second.page.send("/sell")).body, "/sell/signout", {});
  await refused(w, copy, current);
  const third = await w.signIn(REVIEWER);
  const fresh = (await third.page.send("/sell/review")).body;
  assert.equal((await third.page.post(fresh, "/sell/review", approve)).status, 303);
  assert.equal(await w.decision(), "approved");
  const audit = await w.db.queryOne<{ actor_id: string; after_snapshot: string }>(
    "SELECT actor_id, after_snapshot FROM audit_logs WHERE action = 'personal_review.approved'");
  assert.equal(audit!.actor_id, "outsider");
  assert.match(audit!.after_snapshot, /staging_named_reviewer/);
  const approved = (await third.page.send("/sell/review")).body;
  assert.equal((await third.page.post(approved, "/sell/review", { decision: "revoked", reason: "check" })).status, 303);
  assert.equal(await w.decision(), "revoked");
  assert.deepEqual((await w.db.query<{ action: string }>(
    "SELECT action FROM audit_logs WHERE entity_type = 'personal_review_grant' ORDER BY created_at, id")).map(row => row.action),
  ["personal_review_grant.granted", "personal_review_grant.revoked", "personal_review_grant.granted"]);
});

test("the named staging reviewer is refused when old, expired, in another tenant or not the named account", async t => {
  const w = await reviewWorld(t);
  await w.grant("grant");
  // Customers: the submitter and a visitor. A grant alone does not name an account.
  await w.db.execute("INSERT INTO personal_review_grants(tenant_id,user_id,granted_until) VALUES ('neo','tester',now()+interval '1 hour')");
  const other = await w.signIn(TESTER);
  await refused(w, other.page);
  await refused(w, w.browser());

  const named = await w.signIn(REVIEWER);
  const queue = (await named.page.send("/sell/review")).body;
  assert.match(queue, /Trainers/);
  await w.db.execute("UPDATE commerce_web_sessions SET verified_at = now() - interval '61 minutes' WHERE user_id = 'outsider'");
  await refused(w, named.page, queue);

  await w.db.execute("UPDATE personal_review_grants SET granted_until = now() - interval '1 second' WHERE user_id = 'outsider'");
  await refused(w, (await w.signIn(REVIEWER)).page, queue);

  await w.db.execute("UPDATE personal_review_grants SET tenant_id = 'other', granted_until = now() + interval '1 hour' WHERE user_id = 'outsider'");
  await refused(w, (await w.signIn(REVIEWER)).page, queue);

  await assert.rejects(setStagingReviewerGrant(w.db, { APP_ENV: "production", STAGING_PERSONAL_REVIEWER_USER_ID: "outsider" },
    { tenantId: "neo", action: "grant" }), { code: "denied" });
  await assert.rejects(setStagingReviewerGrant(w.db, { APP_ENV: "staging" }, { tenantId: "neo", action: "grant" }), { code: "denied" });
  await assert.rejects(setStagingReviewerGrant(w.db, { APP_ENV: "staging", STAGING_PERSONAL_REVIEWER_USER_ID: "nobody" },
    { tenantId: "neo", action: "grant" }), { code: "ineligible" });
});

test("the named staging reviewer cannot review their own item, and a decision rechecks the grant inside its transaction", async t => {
  const own = await reviewWorld(t, { STAGING_PERSONAL_REVIEWER_USER_ID: "tester" });
  await own.grant("grant");
  const self = await own.signIn(TESTER);
  const page = await self.page.send("/sell/review");
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body, /Trainers/);
  assert.equal((await self.page.send(own.photoPath)).status, 404);
  const route = { routeId: (await own.db.queryOne<{ route_id: string }>("SELECT route_id FROM commerce_web_sessions LIMIT 1"))!.route_id, tenantId: "neo" };
  const reviewer = (jar: Map<string, string>, userId: string) => ({ reviewer: { userId, token: jar.get("neo_owner_session"), route } });
  await assert.rejects(decideReview(own.db, reviewer(self.jar, "tester"), { reviewId: own.review.id, decision: "approved" }), { code: "denied" });

  const w = await reviewWorld(t);
  await w.grant("grant");
  const named = await w.signIn(REVIEWER);
  const operator = reviewer(named.jar, "outsider");
  // A revocation still being written by someone else is not waited past.
  let finish!: () => void, written!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const started = new Promise<void>(resolve => { written = resolve; });
  const writer = w.db.transaction(async tx => {
    await tx.execute("UPDATE personal_review_grants SET revoked_at = now() WHERE user_id = 'outsider'");
    written();
    await hold;
  });
  await started;
  await assert.rejects(decideReview(w.db, operator, { reviewId: w.review.id, decision: "approved" }), { code: "busy" });
  finish();
  await writer;
  await assert.rejects(decideReview(w.db, operator, { reviewId: w.review.id, decision: "approved" }), { code: "denied" });
  assert.equal(await w.decision(), "pending");
});

test("without the named account there is no review page, and only staging accepts the setting", async t => {
  const w = await reviewWorld(t, { STAGING_PERSONAL_REVIEWER_USER_ID: "" });
  await w.db.execute("INSERT INTO personal_review_grants(tenant_id,user_id,granted_until) VALUES ('neo','outsider',now()+interval '1 hour')");
  const named = await w.signIn(REVIEWER);
  const page = await named.page.send("/sell/review");
  assert.doesNotMatch(page.body, /Personal item review|Trainers/);
  assert.notEqual(page.status, 200);
  for (const APP_ENV of ["local", "test", "production"]) {
    assert.throws(() => readEnv({ DATABASE_URL: source.DATABASE_URL, APP_ENV, STAGING_PERSONAL_REVIEWER_USER_ID: "x" }), /STAGING_|APP_ENV.*staging/);
  }
});

test("review pages in a browser on desktop and mobile", { skip: !process.env.NEO_BROWSER_FIXTURE_EVIDENCE }, async t => {
  const w = await reviewWorld(t);
  await w.grant("grant");
  let named = await w.signIn(REVIEWER);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const [label, viewport] of [["desktop", { width: 1280, height: 900 }], ["mobile", { width: 390, height: 844 }]] as const) {
    const context = await browser.newContext({ viewport });
    await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      const answer = await new Promise<{ status: number; type: string; body: Buffer }>((resolve, reject) => {
        const outgoing = request({ host: "127.0.0.1", port: w.port, path: url.pathname, headers: {
          host: "stage.example.test", cookie: [...named.jar].map(([k, v]) => `${k}=${v}`).join("; ") } }, response => {
          const chunks: Buffer[] = [];
          response.on("data", chunk => chunks.push(chunk));
          response.on("end", () => resolve({ status: response.statusCode!, type: String(response.headers["content-type"]), body: Buffer.concat(chunks) }));
        });
        outgoing.on("error", reject);
        outgoing.end();
      });
      await route.fulfill({ status: answer.status, contentType: answer.type, body: answer.body });
    });
    const tab = await context.newPage();
    const shot = async (name: string) => tab.screenshot({ path: join(process.env.NEO_BROWSER_FIXTURE_EVIDENCE!, `${name}-${label}.png`), fullPage: true });
    await tab.goto("https://stage.example.test/sell/review");
    assert.equal(await tab.evaluate(`document.querySelector("img[alt='Proposed photo 1']").naturalWidth > 0`), true);
    await shot("review-queue");
    await w.grant("revoke");
    await tab.reload();
    await shot("review-refused");
    await w.grant("grant");
    named = await w.signIn(REVIEWER);
    await context.close();
  }
});
