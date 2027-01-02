import "./support/block-network";
import { preparePrivateTurn } from "../../../whatsapp/neo-commerce/src/private-turn";
import { getInboxEvent } from "../src/shared/durable-queue";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { createMerchant, createStore, createUser, findUserByPhoneNumber } from "../src/commerce/commerce";
import { createProduct, createProductVariant, getPublicProductPage, publishProduct } from "../src/commerce/catalog";
import { verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { answerAdminSignIn } from "../src/commerce/admin-chat-sign-in";
import { createSubmission } from "../src/commerce/owner-publication";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";
import { createCreatorProfile } from "../src/commerce/creators";
import { submitCheckout } from "../src/entry/web";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { privateHomesRoute, readEnv } from "../src/shared/env";
import type { WhatsAppInboundWebhookEvent, WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { commerceWhatsAppAccessPolicy } from "../src/shared/closed-beta";
import { canQueueSignInLink, createCertifiedWhatsAppProvider, providerCertificationGate, providerCertificationTargetsFromEnv } from "../src/shared/provider-certification";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";
import { seedExistingSeller } from "./support/existing-seller";

const source = {
  ...Object.fromEntries(["PAYMENT", "LOGISTICS", "AI", "IDENTITY", "NIN", "UPLOAD"].map((name) => [`MOCK_${name}_PROVIDER`, "true"])),
  APP_ENV: "staging",
  STAGING_OPEN_ACCESS_ENABLED: "true", STAGING_SAVED_REQUESTS_ENABLED: "true",
  APP_URL: "https://stage.example.test",
  DATABASE_URL: "postgresql://localhost:5549/staging_fixture",
  AUTH_SESSION_SECRET: "synthetic-session-secret-for-testing",
  PROVIDER_CERTIFICATION_ENVIRONMENT: "staging-test",
  PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
  PRODUCTION_FORBIDDEN_HOSTS: "production.example.test",
  PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: "production-fixtures",
  PRODUCTION_FORBIDDEN_WABA_IDS: "10001",
  PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
  STAGING_ALLOWED_RECIPIENT_PHONES: "",
  STAGING_PERSONAL_ITEMS_ENABLED: "true", PUBLIC_WHATSAPP_PHONE_NUMBER: "+2348000000011",
  CLOSED_BETA_PROVIDER_WRITES_ENABLED: "true",
  AUTOMATED_COMMERCE_WRITES_ENABLED: "true",
  PAYSTACK_SECRET_KEY: "sk_test_synthetic_fixture",
  CLOSED_BETA_PHONE_NUMBERS: "",
  MOCK_WHATSAPP_PROVIDER: "false",
  META_APP_SECRET: "synthetic-app-secret",
  META_WHATSAPP_WEBHOOK_VERIFY_TOKEN: "synthetic-verify-token",
  META_CREDENTIAL_VERSION: "meta-staging-fixture",
  META_WHATSAPP_ACCESS_TOKEN: "synthetic-access-token",
  META_WHATSAPP_PHONE_NUMBER_ID: "30001",
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
};

function customerServer(env: ReturnType<typeof readEnv>) {
  const sent: WhatsAppOutboundMessage[] = [];
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  return async function start(connection: ReturnType<typeof openTestDatabase>) {
    const server = createAppServer({ db: connection, env, workerEnabled: () => true, whatsappProvider: {
      name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
      sendMessage(message) {
        sent.push(message);
        return { providerMessageId: "wamid." + randomUUID() };
      },
    } });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return {
      close: () => new Promise<void>(resolve => server.close(() => resolve())),
      async send(phone: string, input: string | { id: string; title: string }, forwarded = false) {
        const payload = typeof input === "string" ? { type: "text", text: { body: input } }
          : { type: "interactive", interactive: { type: "button_reply", button_reply: input } };
        const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
          changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: source.META_WHATSAPP_PHONE_NUMBER_ID },
            messages: [{ id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: phone.slice(1), ...(forwarded ? { context: { forwarded: true } } : {}), ...payload }] } }] }] });
        const before = sent.length;
        const signature = "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex");
        const response = await fetch("http://127.0.0.1:" + port + "/webhooks/whatsapp", {
          method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body,
        });
        const receipt = await response.text();
        assert.equal(response.status, 200, receipt);
        const { inboxEventId } = JSON.parse(receipt) as { inboxEventId: string };
        const completed = () => connection.queryOne("SELECT id FROM inbox_events WHERE id=$1 AND status='completed'", [inboxEventId]);
        for (let i = 0; i < 150 && (sent.length === before || !await completed()); i++) await delay(100);
        assert.ok(await completed(), "signed event did not complete");
        const reply = sent[before];
        assert.equal(reply?.toPhoneNumber, phone, String(input));
        return { inboxEventId, text: reply?.body ?? reply?.interactive?.body ?? "", controls: reply?.interactive };
      },
    };
  };
}

const SHOP_OWNER = "+2348100101298";

test("signed help shows reminders and apartment search only where enabled", async t => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  await seedExistingSeller(db, SHOP_OWNER);
  const mapping = {
    routeId: "commerce-primary", tenantId: "neo", homesTenantId: "neo-homes", catalogue: "local",
    accountId: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID, addressId: source.META_WHATSAPP_PHONE_NUMBER_ID,
  };
  const enabled = { ...source, STAGING_PRIVATE_TURNS_ENABLED: "true" };
  const mapped = { ...enabled, STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify(mapping) };
  for (const key of ["addressId", "accountId", "routeId"]) {
    assert.throws(() => readEnv({ ...mapped, STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ ...mapping, [key]: "99999" }) }),
      /STAGING_PRIVATE_HOMES_ROUTE/);
  }
  const shopOnly = { ...enabled, STAGING_PERSONAL_ITEMS_ENABLED: "false" };
  for (const config of [source, enabled, mapped, shopOnly]) {
    const app = await customerServer(readEnv(config))(db);
    try {
      const { text } = await app.send("+2348100101295", "What can you do?");
      assert.equal(/reminders/i.test(text), config !== source);
      assert.equal(/apartments/i.test(text), config === mapped);
      if (config !== source) {
        for (const question of ["Help", "Menu"]) {
          assert.equal((await app.send("+2348100101295", question)).text, text);
        }
        for (const option of ["Find products", "Cancel an order", "refund", "return", "person on the Neo team", "delete your Neo data"]) {
          assert.ok(text.includes(option), option);
        }
        // Shop work is described only to someone who owns a shop.
        assert.doesNotMatch(text, /payout|your customers|your shop/i);
        const owned = (await app.send(SHOP_OWNER, "What can you do?")).text;
        for (const option of ["payout", "your customers", "your shop"]) assert.ok(owned.includes(option), option);
        assert.doesNotMatch(text, /(?:register|create|open|start) (?:as a seller|a shop)/i);
        assert.equal(/list an item you want to sell without opening a shop/i.test(text), config !== shopOnly);
        assert.match(text, /WhatsApp delivery.*not guaranteed/i);
      }
    } finally {
      await app.close();
    }
  }
});

test("signed private follow-ups take precedence over order tracking", async t => {
  const db = openTestDatabase();
  const start = customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true" }));
  let server: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await server?.close(); await db.close(); });
  await runMigrations(db);
  const app = server = await start(db);
  const send = (body: string | { id: string; title: string }) => app.send("+2348100101296", body);
  const review = await send("Remind me in two minutes to drink water.");
  assert.ok(review.controls?.type === "button");
  const confirm = review.controls.buttons.find(b => b.title === "Confirm reminder");
  assert.ok(confirm);
  assert.match((await send(confirm)).text, /reminder saved/i);
  assert.match((await send("What are you currently doing for me?")).text, /drink water/i);
  const change = await send("Change that reminder to five minutes.");
  assert.match(change.text, /drink water/i);
  assert.ok(change.controls?.type === "button" && change.controls.buttons.some(b => b.title === "Confirm reminder"));

  await send("Find me black sneakers under ₦20,000.");
  const price = await send("Track the price for me.");
  assert.match(price.text, /can’t track prices or send a price alert.*black sneakers, below ₦20,000.*nothing is saved yet/is);
  assert.ok(price.controls?.type === "button" && price.controls.buttons.some(b => b.title === "Save request"));
  assert.doesNotMatch(price.text, /orders purchased/i);
  assert.match((await send("Track my order")).text, /orders purchased/i);
  assert.match((await send("Track the price for me.")).text, /can’t track that price/i);
  assert.match((await send("Show me everything I’m tracking.")).text, /drink water/i);
  assert.match((await send("Stop monitoring the apartment.")).text, /can’t check property watches.*nothing was changed/i);
});

test("activity buttons read current records for the sender without changing them", async t => {
  const db = openTestDatabase();
  const start = customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true",
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ routeId: "commerce-primary", tenantId: "neo",
      homesTenantId: "neo-homes", catalogue: "local", accountId: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      addressId: source.META_WHATSAPP_PHONE_NUMBER_ID }),
  }));
  let server: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await server?.close(); await db.close(); });
  await runMigrations(db);
  const app = server = await start(db);
  const phone = "+2348100101296";
  const send = (input: string | { id: string; title: string }) => app.send(phone, input);
  const buttons = (reply: Awaited<ReturnType<typeof send>>) => {
    assert.ok(reply.controls?.type === "button", reply.text);
    return reply.controls.buttons;
  };
  assert.equal((await send("My activity")).controls, undefined);
  const review = await send("Remind me in two minutes to drink water.");
  await send(buttons(review).find(b => b.title === "Confirm reminder")!);
  const first = buttons(await send("What are you currently doing for me?"));
  assert.deepEqual(first.map(b => b.title), ["Reminder times"]);
  assert.match((await send(first[0]!)).text, /drink water.*Africa\/Lagos/s);
  await send("I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.");
  const records = () => Promise.all(["neo_reminders", "neo_tasks", "neo_task_wake_rules", "homes_search_subscriptions",
    "neo_demand_requests", "neo_notification_permissions"].map(table => db.query(`SELECT * FROM ${table}`)));
  const before = await records();
  const both = buttons(await send("Show me everything I’m tracking."));
  assert.deepEqual(both.map(b => b.title), ["Reminder times", "Home search details"]);
  const home = await send(both[1]!);
  assert.match(home.text, /Karsana.*₦3,000,000/s);
  assert.doesNotMatch(home.text, /drink water/);
  assert.equal((await send("Home search details")).text, home.text);
  assert.match((await send(buttons(home)[0]!)).text, /drink water.*Karsana/s);
  assert.doesNotMatch((await app.send("+2348100101298", both[1]!)).text, /Karsana|drink water/);
  assert.deepEqual(await records(), before);
  await send("Save request: black sneakers, under ₦20,000");
  const all = buttons(await send("My activity"));
  const budgets = await send(all.find(b => b.title === "Request budgets")!);
  assert.match(budgets.text, /black sneakers.*below ₦20,000/s);
  assert.ok(buttons(await send("used, Tanke only")).some(b => b.title === "Confirm"));
});

test("old activity buttons cannot answer a draft after private turns are disabled", async t => {
  const db = openTestDatabase();
  let app: Awaited<ReturnType<ReturnType<typeof customerServer>>> | undefined;
  t.after(async () => { await app?.close(); await db.close(); });
  await runMigrations(db);
  app = await customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "false" }))(db);
  const phone = "+2348100101296";
  await app.send(phone, "Save request: black sneakers, under ₦20,000");
  for (const tap of [{ id: "activity:times", title: "Reminder times" }, { id: "activity:back", title: "Back to activity" }]) {
    const stale = await app.send(phone, tap);
    assert.match(stale.text, /out of date/i);
    assert.equal(stale.controls, undefined);
  }
  const review = await app.send(phone, "used, Tanke only");
  assert.match(review.text, /black sneakers/i);
  assert.ok(review.controls?.type === "button" && review.controls.buttons.some(b => b.title === "Confirm"));
  assert.deepEqual(await db.query("SELECT state FROM neo_demand_requests"), [{ state: "draft" }]);
});

test("a forwarded price question cannot trigger a private reply when private turns are disabled", async t => {
  const db = openTestDatabase();
  const start = customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "false" }));
  let app: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await app?.close(); await db.close(); });
  await runMigrations(db);
  app = await start(db);
  const price = await app.send("+2348100101297", "Track the price for me.", true);
  assert.doesNotMatch(price.text, /can’t track that price|save request/i);
  assert.deepEqual(await db.query("SELECT state FROM neo_demand_requests"), []);
});

for (const forwarded of [true, false]) {
  test(`price question during ${forwarded ? "a forward" : "a saved request draft"} never opens orders`, async t => {
    const db = openTestDatabase();
    let app: Awaited<ReturnType<ReturnType<typeof customerServer>>> | undefined;
    t.after(async () => { await app?.close(); await db.close(); });
    await runMigrations(db);
    app = await customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true" }))(db);
    const phone = "+2348100101297";
    await app.send(phone, forwarded ? "Find me black sneakers under ₦20,000." : "Save request: black sneakers, under ₦20,000");
    const price = await app.send(phone, "Track the price for me.", forwarded);
    assert.match(price.text, /can’t track/i);
    assert.doesNotMatch(price.text, /orders|save request/i);
    assert.equal(price.controls, undefined);
    assert.deepEqual(await db.query("SELECT state FROM neo_demand_requests"), forwarded ? [] : [{ state: "draft" }]);
    if (!forwarded) {
      const review = await app.send(phone, "used, Tanke only");
      assert.ok(review.controls?.type === "button" && review.controls.buttons.some(b => b.title === "Confirm"), review.text);
      assert.match(review.text, /black sneakers/i);
      assert.deepEqual(await db.query("SELECT state FROM neo_demand_requests"), [{ state: "draft" }]);
    }
  });
}

test("watch details during a draft are not a price alert request", async t => {
  const db = openTestDatabase();
  const start = customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true" }));
  let app: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await app?.close(); await db.close(); });
  await runMigrations(db);
  app = await start(db);
  const phone = "+2348100101297";
  const draft = await app.send(phone, "Save request: Casio watch");
  assert.match(draft.text, /still needed/i);
  const details = await app.send(phone, "Watch, Casio, price under ₦20,000");
  assert.doesNotMatch(details.text, /can’t track|price alert|orders purchased/i);
  assert.match(details.text, /send only details/i);
  assert.match((await app.send(phone, "Watch the price for me.")).text, /can’t track/i);
  const review = await app.send(phone, "used, Tanke only, under ₦20,000");
  assert.match(review.text, /Casio watch.*20,000/is);
  assert.ok(review.controls?.type === "button" && review.controls.buttons.some(b => b.title === "Confirm"), review.text);
  assert.deepEqual(await db.query("SELECT state FROM neo_demand_requests"), [{ state: "draft" }]);
});

test("only the immediately offered search can become a private draft, and only Confirm saves it", async t => {
  const db = openTestDatabase();
  const start = customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true" }));
  let server: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await server?.close(); await db.close(); });
  await runMigrations(db);
  const app = server = await start(db);
  const phone = "+2348100101297";
  const send = (body: string | { id: string; title: string }) => app.send(phone, body);
  const search = "Find me black sneakers under ₦20,000.";
  const track = "Track the price for me.";
  await send(search);
  const other = await app.send("+2348100101298", track);
  assert.doesNotMatch(other.text, /sneakers|save request/i);
  await send("What can you do?");
  assert.doesNotMatch((await send(track)).text, /save request/i);
  await send(search);
  await db.execute("UPDATE chat_sessions SET last_message_at=$1 WHERE phone_number=$2", [new Date(Date.now() - 3600000).toISOString(), phone]);
  assert.doesNotMatch((await send(track)).text, /save request/i);
  for (const path of ["{message,channelAddress,routeId}", "{message,interactive,buttons,0,id}"]) {
    await send(search);
    const changed = await db.execute(
      `UPDATE outbox_commands SET canonical_payload_json = jsonb_set(canonical_payload_json::jsonb, $1::text[], '"unrelated"')::text
       WHERE canonical_payload_json::jsonb->>'sourceEventId' = (SELECT latest_processed_event_id FROM chat_sessions WHERE phone_number=$2)`,
      [path, phone]);
    assert.equal(Number(changed.changes), 1);
    assert.doesNotMatch((await send(track)).text, /save request/i);
  }
  await send(search);
  const price = await send(track);
  assert.ok(price.controls?.type === "button", price.text);
  const save = price.controls.buttons.find(b => b.title === "Save request");
  assert.ok(save);
  assert.deepEqual(await db.query("SELECT state FROM neo_demand_requests"), []);
  assert.match((await send(save)).text, /not saved yet/i);
  const review = await send("used, Tanke only");
  assert.ok(review.controls?.type === "button", review.text);
  const confirm = review.controls.buttons.find(b => b.title === "Confirm");
  assert.ok(confirm, review.text);
  assert.deepEqual(await db.query("SELECT state FROM neo_demand_requests"), [{ state: "draft" }]);
  await send(confirm);
  assert.deepEqual(await db.query("SELECT state, requirements->>'notify' AS notify FROM neo_demand_requests"),
    [{ state: "active", notify: "none" }]);
});

test("open staging keeps two new WhatsApp customers separate across follow-up, confirmation and restart", async t => {
  const env = readEnv(source);
  assert.equal(env.STAGING_ALLOWED_RECIPIENT_PHONES?.length ?? 0, 0);
  assert.equal(env.CLOSED_BETA_PHONE_NUMBERS?.length ?? 0, 0);
  const buyer = "+2348100101201";
  const seller = "+2348100101202";
  const db = openTestDatabase();
  const start = customerServer(env);
  let app: Awaited<ReturnType<typeof start>> | undefined;
  let restarted: typeof db | undefined;
  t.after(async () => {
    await app?.close();
    await restarted?.close();
    await db.close();
  });
  await runMigrations(db);
  assert.deepEqual(await db.query("SELECT id FROM users WHERE phone_number IN ($1,$2)", [buyer, seller]), []);
  const requests = () => db.query(`SELECT u.phone_number, r.state, r.requirements->>'notify' AS notify
    FROM neo_demand_requests r JOIN users u ON u.id=r.participant_id`);
  app = await start(db);
  assert.match((await app.send(buyer, "Save request: headphones")).text, /headphones|condition|budget/i);
  const review = await app.send(buyer, "used, Tanke only, under ₦60k");
  assert.match(review.text, /headphones.*used.*Tanke.*60,000/i);
  assert.ok(review.controls?.type === "button", review.text);
  const confirm = review.controls.buttons.find(b => b.title === "Confirm");
  assert.ok(confirm);
  assert.match((await app.send(seller, confirm)).text, /out of date/i);
  assert.deepEqual(await requests(), [{ phone_number: buyer, state: "draft", notify: "none" }]);
  assert.match((await app.send(buyer, confirm)).text, /Saved privately/i);
  await app.close();
  const schema = await db.queryOne<{ name: string }>("SELECT current_schema() AS name");
  assert.ok(schema);
  restarted = openDatabase(testPostgresDatabaseUrl(), { schema: schema.name, dropSchemaOnClose: false });
  app = await start(restarted);
  const other = await app.send(seller, "My requests");
  assert.match(other.text, /no open saved requests/i);
  assert.doesNotMatch(JSON.stringify(other), /headphones|Tanke|60,000/i);
  assert.match((await app.send(buyer, "My requests")).text, /headphones/i);
  assert.deepEqual(await requests(), [{ phone_number: buyer, state: "active", notify: "none" }]);
  assert.match((await app.send(seller, "Abeg help me sell this phone.")).text, /https:\/\/stage\.example\.test\/sell/);
  assert.deepEqual(await db.query("SELECT reference FROM neo_personal_items WHERE state='published'"), []);
});

async function signInHarness(t: TestContext) {
  const env = readEnv(source);
  const db = openTestDatabase();
  const sent: WhatsAppOutboundMessage[] = [];
  const worker = { on: true };
  const meta = createMetaWhatsAppProviderFromEnv(env);
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = meta;
  await runMigrations(db);
  const server = createAppServer({ db, env, workerEnabled: () => worker.on, whatsappProvider: {
    name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
    sendMessage(message) { sent.push(message); return { providerMessageId: "wamid." + randomUUID() }; },
  } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); });
  const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  async function says(phone: string, text = "Hello") {
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: source.META_WHATSAPP_PHONE_NUMBER_ID },
        messages: [{ id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: phone.slice(1), type: "text", text: { body: text } }] } }] }] });
    const signature = "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex");
    const response = await fetch(origin + "/webhooks/whatsapp", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body });
    assert.equal(response.status, 200);
    const { inboxEventId } = await response.json() as { inboxEventId: string };
    for (let i = 0; i < 150 && !await db.queryOne("SELECT id FROM inbox_events WHERE id=$1 AND status='completed'", [inboxEventId]); i++) await delay(100);
  }
  // Staff links are plain text with the address on its own last line; the others are one button.
  const linkOf = (m: WhatsAppOutboundMessage) => m.interactive?.type === "cta_url" ? m.interactive.url : /\nhttps?:\S+$/.exec(m.body ?? "")?.[0].slice(1);
  const links = (phone: string, path: string) => sent.filter(m => m.toPhoneNumber === phone && linkOf(m)?.includes(path));
  async function ask(path: string, phone: string) {
    const response = await fetch(origin + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phoneNumber: phone }) });
    return { status: response.status, body: await response.text() };
  }
  async function claim(path: string, phone: string, command: string) {
    await ask(path, phone);
    let status: string | undefined;
    for (let i = 0; i < 100; i++) {
      status = (await db.queryOne<{ status: string }>("SELECT status FROM outbox_commands WHERE idempotency_key LIKE $1 ORDER BY created_at DESC LIMIT 1", [command + ":%"]))?.status;
      if (!status || status !== "pending" && status !== "processing") break;
      await delay(100);
    }
    return status;
  }
  const provider = createCertifiedWhatsAppProvider(db, { name: "meta", verifyWebhookSignature, parseInboundWebhook,
    sendMessage: () => ({ providerMessageId: "wamid." + randomUUID() }) },
    providerCertificationGate(env, providerCertificationTargetsFromEnv(env, { whatsapp: "meta", payment: "mock", logistics: "mock", payout: "mock" }).whatsapp),
    commerceWhatsAppAccessPolicy(env));
  const refused = async (message: WhatsAppOutboundMessage, why: string) =>
    await assert.rejects(async () => { await provider.sendMessage(message); }, /certification/, why);
  const url = (message: WhatsAppOutboundMessage, value: string) => ({ ...message, interactive: { ...message.interactive as { type: "cta_url"; body: string; buttonText: string; url: string }, url: value } });
  return { env, db, worker, says, links, linkOf, claim, ask, provider, refused, url };
}

test("open staging sends a staff sign-in link only for a live challenge to an admin who just messaged", async t => {
  const { env, db, worker, says, links: allLinks, linkOf, claim: claimPath, provider, refused } = await signInHarness(t);
  const links = (phone: string) => allLinks(phone, "/admin/verify");
  const claim = (phone: string) => claimPath("/admin/claim", phone, "admin-challenge:%");
  const suffix = String(Date.now()).slice(-6);
  const admin = "+2348101" + suffix, silent = "+2348102" + suffix, customer = "+2348103" + suffix;
  await createUser(db, { phoneNumber: admin, roles: ["super_admin"] });
  await createUser(db, { phoneNumber: silent, roles: ["super_admin"] });
  const roles = () => Promise.all([admin, silent, customer].map(async phone => (await findUserByPhoneNumber(db, phone))?.roles));
  await says(admin);
  await says(customer);
  const before = await roles();
  assert.equal(await claim(admin), "completed");
  assert.equal(links(admin).length, 1);
  assert.deepEqual(await db.query("SELECT id FROM message_events WHERE body LIKE '%/admin/verify%'"), [], "the link stays out of chat history");
  await claim(customer);
  // An admin who has not messaged gets no queued link, so there is nothing to dead letter.
  const queued = async () => (await db.query<{ status: string }>("SELECT status FROM outbox_commands WHERE idempotency_key LIKE 'admin-challenge:%'")).map(c => c.status);
  const beforeSilent = await queued();
  await claim(silent);
  assert.deepEqual(await queued(), beforeSilent);
  assert.ok(!beforeSilent.includes("dead_letter"));
  assert.equal(links(customer).length + links(silent).length, 0);
  assert.deepEqual(await roles(), before);
  // The queue check follows the send guard: a certified sender is not held to the recent message.
  const gate = providerCertificationGate(env, providerCertificationTargetsFromEnv(env, { whatsapp: "meta", payment: "mock", logistics: "mock", payout: "mock" }).whatsapp);
  assert.equal(await canQueueSignInLink(db, gate, "30001", silent), false);
  assert.equal(await canQueueSignInLink(db, gate, "30001", admin), true);
  assert.equal(await canQueueSignInLink(db, gate, "30002", admin), false);
  assert.equal(await canQueueSignInLink(db, { ...gate, required: false }, "30001", silent), true);

  // The same provider rule, one broken condition at a time. Nothing but the original queued link gets through.
  const real = links(admin)[0]!;
  const context = real.commandContext!;
  // Stop the worker so it does not pick the command up again while the test holds it as dispatching.
  worker.on = false;
  await delay(1500);
  await db.execute("UPDATE outbox_commands SET status='processing' WHERE id=$1", [context.commandId]);
  await provider.sendMessage(real);
  const link = linkOf(real)!;
  const saying = (body: string) => ({ ...real, body });
  await refused(saying(real.body!.replace(link, link + "&next=https://elsewhere.example.test")), "extra parameter");
  await refused(saying(real.body!.replace(env.APP_URL, "https://elsewhere.example.test")), "other origin");
  await refused(saying("Pay here\n\n" + link), "other text");
  await refused(saying("Pay here https://elsewhere.example.test\n" + real.body), "text before the link");
  await refused({ ...real, commandContext: undefined }, "not queued");
  await refused({ ...real, commandContext: { ...context, idempotencyKey: "admin-challenge:other:whatsapp_response:0" } }, "other challenge");
  await refused({ ...real, toPhoneNumber: silent }, "other admin");
  await refused({ ...real, channelAddress: { businessAccountId: "40001", phoneNumberId: "30001" } }, "addressed send");
  await refused({ ...real, messageType: "interactive", interactive: { type: "cta_url", body: real.body!, buttonText: "Continue securely", url: link } }, "button message");
  await db.execute("UPDATE outbox_commands SET status='pending' WHERE id=$1", [context.commandId]);
  await refused(real, "command not being dispatched");
  await db.execute("UPDATE outbox_commands SET status='processing' WHERE id=$1", [context.commandId]);
  const restore = async (change: string, undo: string, values: string[], why: string) => {
    await db.execute(change, values);
    await refused(real, why);
    await db.execute(undo, values);
    await provider.sendMessage(real);
  };
  const [{ user_id }] = await db.query<{ user_id: string }>("SELECT user_id FROM admin_auth_challenges WHERE phone_number=$1", [admin]);
  await restore("UPDATE admin_auth_challenges SET consumed_at=created_at WHERE user_id=$1", "UPDATE admin_auth_challenges SET consumed_at=NULL WHERE user_id=$1", [user_id], "used link");
  await restore("UPDATE users SET identity_state='suspended' WHERE id=$1", "UPDATE users SET identity_state='active' WHERE id=$1", [user_id], "inactive account");
  const inbound = "conversation_key LIKE '%' || $1";
  await restore(`UPDATE inbox_events SET occurred_at=(occurred_at::timestamptz - interval '25 hours')::text WHERE ${inbound}`,
    `UPDATE inbox_events SET occurred_at=to_char((occurred_at::timestamptz + interval '25 hours') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') WHERE ${inbound}`, [admin.slice(1)], "window closed");
  await restore(`UPDATE inbox_events SET payload_json=replace(payload_json,'30001','30002') WHERE ${inbound}`,
    `UPDATE inbox_events SET payload_json=replace(payload_json,'30002','30001') WHERE ${inbound}`, [admin.slice(1)], "other sending number");
  const { roles_json } = (await db.queryOne<{ roles_json: string }>("SELECT roles_json FROM users WHERE id=$1", [user_id]))!;
  await db.execute("UPDATE users SET roles_json='[\"buyer\"]' WHERE id=$1", [user_id]);
  await refused(real, "role removed");
  await db.execute("UPDATE users SET roles_json=$1 WHERE id=$2", [roles_json, user_id]);
  await db.execute("UPDATE admin_auth_challenges SET expires_at=created_at WHERE user_id=$1", [user_id]);
  await refused(real, "expired link");
});

test("an admin who messages admin login gets one sign-in link, and nobody else does", async t => {
  const { db, says, links, linkOf } = await signInHarness(t);
  const suffix = String(Date.now()).slice(-6);
  const admin = "+2348108" + suffix, customer = "+2348109" + suffix;
  await createUser(db, { phoneNumber: admin, roles: ["ops_admin"] });
  const challenges = async () => (await db.query<{ phone_number: string }>("SELECT phone_number FROM admin_auth_challenges")).map(row => row.phone_number);
  const sent = async (phone: string) => {
    for (let i = 0; i < 100 && !links(phone, "/admin/verify").length; i++) await delay(100);
    return links(phone, "/admin/verify");
  };

  // The words alone give nothing to someone who is not staff, and staff must say exactly this.
  await says(customer, "admin login");
  await says(admin, "how do I do an admin login?");
  assert.deepEqual(await challenges(), []);

  await says(admin, " Admin Login ");
  const [link] = await sent(admin);
  assert.ok(link, "the link reaches the admin");
  assert.deepEqual(await challenges(), [admin]);
  assert.equal(links(admin, "/admin/verify").length, 1);
  assert.equal(links(customer, "/admin/verify").length, 0);
  assert.equal(link.messageType, "text");
  const url = new URL(linkOf(link)!);
  assert.ok((await verifyAdminAuthChallenge(db, url.searchParams.get("token")!)).id);

  // Running the same message again issues nothing, and another Neo number does not hear the command.
  const message = { eventId: "e", providerMessageId: "m", fromPhoneNumber: admin, messageType: "text" as const, body: "admin sign in", rawPayload: {},
    channelAddress: { businessAccountId: "40001", phoneNumberId: "30001" } };
  let sends = 0;
  const ask = (eventId: string, phoneNumberId: string) => answerAdminSignIn(db, { message, eventId, receivedAt: new Date().toISOString(),
    appUrl: "https://stage.example.test", phoneNumberId, send: async () => { sends += 1; } });
  assert.equal(await ask("again-" + suffix, "30001"), true);
  assert.equal(await ask("again-" + suffix, "30001"), true);
  assert.equal(sends, 1);
  assert.equal(await ask("elsewhere-" + suffix, "30002"), false);
  assert.equal(sends, 1);
});

test("open staging sends shop, order and creator sign-in links only to their live owners", async t => {
  const { env, db, worker, says, links, claim, provider, refused, url } = await signInHarness(t);
  const suffix = String(Date.now()).slice(-6);
  const seller = "+2348104" + suffix, buyer = "+2348105" + suffix, creator = "+2348106" + suffix, stranger = "+2348107" + suffix;
  const owner = await createUser(db, { phoneNumber: seller, roles: ["merchant_owner"], name: "Fixture Seller" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Fixture Shop " + suffix, category: "beauty",
    whatsappNumber: seller, verificationStatus: "verified", kycLevel: "basic", status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Fixture Shop", slug: "fixture-shop-" + suffix, status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Fixture lamp", category: "home", basePrice: 500_000 });
  await createProductVariant(db, { productId: product.id, sku: "LAMP-" + suffix, name: "Default", price: 500_000, initialStock: 2 });
  await publishProduct(db, product.id);
  const page = (await getPublicProductPage(db, store.slug, product.id))!;
  const { order } = await submitCheckout(db, page, { buyerName: "Fixture Buyer", phoneNumber: buyer, line1: "4 Fixture Street",
    city: "Yaba", state: "Lagos", paymentMethod: "bank_transfer" });
  const person = await createUser(db, { phoneNumber: creator, name: "Fixture Creator" });
  await createCreatorProfile(db, { actor: { actorType: "user", actorId: person.id }, displayName: "Fixture Creator", handle: "fixture-" + suffix, userId: person.id });
  for (const phone of [seller, buyer, creator, stranger]) await says(phone);

  const orderPath = "/orders/" + order.orderNumber;
  assert.equal(await claim("/seller/claim", seller, "seller-challenge"), "completed");
  assert.equal(await claim("/creator/claim", creator, "creator-challenge"), "completed");
  assert.equal(await claim(orderPath + "?next=dispute", buyer, "buyer-order-challenge"), "completed");
  await claim("/seller/claim", stranger, "seller-challenge");
  await claim("/creator/claim", stranger, "creator-challenge");
  await claim(orderPath, stranger, "buyer-order-challenge");
  for (const path of ["/seller/verify", "/creator/verify", "/verify"]) assert.equal(links(stranger, path).length, 0, path);

  worker.on = false;
  await delay(1500);
  const cases = [
    { name: "seller", real: links(seller, "/seller/verify")[0]!, table: "seller_auth_challenges", phone: seller,
      lose: ["UPDATE merchants SET owner_user_id=$1 WHERE id=$2", person.id, merchant.id], regain: ["UPDATE merchants SET owner_user_id=$1 WHERE id=$2", owner.id, merchant.id] },
    { name: "creator", real: links(creator, "/creator/verify")[0]!, table: "creator_auth_challenges", phone: creator,
      lose: ["UPDATE creators SET user_id=$1 WHERE user_id=$2", owner.id, person.id], regain: ["UPDATE creators SET user_id=$1 WHERE user_id=$2", person.id, owner.id] },
    { name: "buyer order", real: links(buyer, orderPath + "/verify")[0]!, table: "buyer_order_auth_challenges", phone: buyer,
      lose: ["UPDATE orders SET buyer_id=$1 WHERE id=$2", owner.id, order.id], regain: ["UPDATE orders SET buyer_id=$1 WHERE id=$2", order.buyerId, order.id] },
  ];
  for (const { name, real, table, phone, lose, regain } of cases) {
    assert.ok(real, name);
    await db.execute("UPDATE outbox_commands SET status='processing' WHERE id=$1", [real.commandContext!.commandId]);
    await provider.sendMessage(real);
    const link = (real.interactive as { url: string }).url;
    await refused(url(real, link + "&returnTo=/seller/handoff"), name + " extra parameter");
    await refused(url(real, link.replace(env.APP_URL, "https://elsewhere.example.test")), name + " other origin");
    await refused({ ...real, body: "Pay here" }, name + " other text");
    await refused({ ...real, toPhoneNumber: stranger }, name + " other phone");
    await refused({ ...real, commandContext: { ...real.commandContext!, idempotencyKey: "admin-challenge:x:whatsapp_response:0" } }, name + " other command");
    await refused({ ...real, messageType: "template", interactive: undefined, template: { name: "anything", languageCode: "en_US" } }, name + " template");
    await db.execute(lose[0]!, lose.slice(1));
    await refused(real, name + " no longer the owner");
    await db.execute(regain[0]!, regain.slice(1));
    await provider.sendMessage(real);
    await db.execute(`UPDATE ${table} SET consumed_at=created_at WHERE phone_number=$1`, [phone]);
    await refused(real, name + " used link");
  }
});

test("a repeated order or creator request does not repeat a link that is already on its way", async t => {
  const { db, says, links, claim, ask } = await signInHarness(t);
  const suffix = String(Date.now()).slice(-6);
  const buyer = "+2348108" + suffix, creator = "+2348109" + suffix;
  const owner = await createUser(db, { phoneNumber: "+2348110" + suffix, roles: ["merchant_owner"], name: "Fixture Seller" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Repeat Shop " + suffix, category: "beauty",
    whatsappNumber: owner.phoneNumber, verificationStatus: "verified", kycLevel: "basic", status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Repeat Shop", slug: "repeat-shop-" + suffix, status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Fixture lamp", category: "home", basePrice: 500_000 });
  await createProductVariant(db, { productId: product.id, sku: "AGAIN-" + suffix, name: "Default", price: 500_000, initialStock: 2 });
  await publishProduct(db, product.id);
  const page = (await getPublicProductPage(db, store.slug, product.id))!;
  const { order } = await submitCheckout(db, page, { buyerName: "Fixture Buyer", phoneNumber: buyer, line1: "4 Fixture Street",
    city: "Yaba", state: "Lagos", paymentMethod: "bank_transfer" });
  const person = await createUser(db, { phoneNumber: creator, name: "Fixture Creator" });
  await createCreatorProfile(db, { actor: { actorType: "user", actorId: person.id }, displayName: "Fixture Creator", handle: "again-" + suffix, userId: person.id });
  const orderPath = "/orders/" + order.orderNumber;

  for (const { phone, path, request, command, table } of [
    { phone: creator, path: "/creator/verify", request: "/creator/claim", command: "creator-challenge", table: "creator_auth_challenges" },
    { phone: buyer, path: orderPath + "/verify", request: orderPath, command: "buyer-order-challenge", table: "buyer_order_auth_challenges" },
  ]) {
    const issued = async () => (await db.query(`SELECT id FROM ${table} WHERE phone_number=$1`, [phone])).length;
    // No message from this phone yet, so nothing is queued. Asking again after saying hello must work.
    const answer = await ask(request, phone);
    assert.equal(await issued(), 1, command);
    assert.equal((await db.query("SELECT id FROM outbox_commands o WHERE EXISTS (SELECT 1 FROM " + table
      + " c WHERE c.phone_number=$1 AND o.idempotency_key LIKE '%:' || c.id || ':%')", [phone])).length, 0, command);
    await says(phone);
    // The claim page gives the same answer whether or not the link could be queued.
    assert.deepEqual(await ask(request, phone), answer, command);
    assert.equal(await claim(request, phone, command), "completed", command);
    assert.equal(links(phone, path).length, 1, command);
    await claim(request, phone, command);
    assert.equal(links(phone, path).length, 1, command + " repeated");
    assert.equal(await issued(), 2, command);
    assert.equal((await db.query(`SELECT id FROM ${table} WHERE phone_number=$1 AND consumed_at IS NULL`, [phone])).length, 2, command + " links stay usable");
    // Outside the resend window the person can ask again.
    await db.execute(`UPDATE ${table} SET created_at=$1 WHERE phone_number=$2`, [new Date(Date.now() - 3 * 60_000).toISOString(), phone]);
    const results = await Promise.all(Array.from({ length: 8 }, () => claim(request, phone, command)));
    assert.ok(results.every(status => status === "completed"), command);
    assert.equal(await issued(), 3, command + " simultaneous requests issue only one fresh link");
    assert.equal(links(phone, path).length, 2, command + " after the window");
  }

  // A dispute link goes somewhere else, so it is sent once, then deduplicated like the others.
  const dispute = orderPath + "?next=dispute";
  await claim(dispute, buyer, "buyer-order-challenge");
  await claim(dispute, buyer, "buyer-order-challenge");
  assert.equal(links(buyer, orderPath + "/verify").filter(m => (m.interactive as { url: string }).url.includes("next=dispute")).length, 1);
});

test("seller details after a private handoff keep the review private and leave other topics alone", async t => {
  const db = openTestDatabase();
  const start = customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true",
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ routeId: "commerce-primary", tenantId: "neo",
      homesTenantId: "neo-homes", catalogue: "local", accountId: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      addressId: source.META_WHATSAPP_PHONE_NUMBER_ID }),
  }));
  let server: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await server?.close(); await db.close(); });
  await runMigrations(db);
  const app = server = await start(db);
  const phone = "+2348100101297";
  const send = async (body: string) => (await app.send(phone, body)).text;
  const link = source.APP_URL + "/sell";
  assert.deepEqual(await db.query("SELECT id FROM users WHERE phone_number=$1", [phone]), []);
  assert.ok((await send("I want to sell my phone")).includes(link));
  const reply = await send("iPhone 12, used, 250000, Tanke");
  assert.deepEqual(reply.match(/https?:\/\/\S+/g), [link]);
  assert.match(reply, /Nothing was listed.*Sign in.*review/i);
  assert.doesNotMatch(reply, /iPhone|250000|Tanke/);
  assert.doesNotMatch(await send("My activity"), /\/sell|iPhone|250000/);
  assert.deepEqual(await db.query("SELECT reference FROM neo_personal_items"), []);
  assert.deepEqual(await db.query("SELECT reference FROM personal_web_submissions"), []);
  const seller = await findUserByPhoneNumber(db, phone);
  assert.ok(seller);
  const context = canonicalEntryFromVerifiedRoute({ tenantId: "neo", domain: "commerce", routeId: "commerce-primary" }, phone)!;
  await db.transaction(tx => createSubmission(tx, context, seller.id, "web-draft", { name: "Old phone" }));
  const drafts = () => db.query("SELECT * FROM neo_personal_items");
  const before = await drafts();
  assert.equal(before.length, 1);
  for (const details of ["iPhone 12, used, ₦240,000, Tanke", "iPhone 12, used, N250,000, Tanke",
    "iPhone 12, used, 250000 Tanke", "iPhone 12, good condition, 250000, Tanke",
    "iPhone 12 used 250000 Tanke", "iPhone 12, used, 250000 naira, Tanke",
    "iPhone 12, used, price 250k", "iPhone 12, used, asking 250000", "iPhone 12, used - 250000",
    "iPhone 12, 250000, used", "iPhone 12, tokunbo, 250k", "iPhone 12, used, 250k, I can show photos",
    "used 3 bedroom furniture set, 80k", "iPhone 12, I used it for 6 months, 250k",
    "iPhone 12 we used it small, 250k", "used 128GB iPhone 12, 250k", "fairly used 16GB laptop, 150k",
    "iPhone 12, used 64gb, 200k", "used house generator, 80k"]) {
    assert.ok((await send(details)).includes(link), details);
  }
  assert.match(await send("Cancel"), /closed this prompt/);
  await send("I want to sell my phone");
  const home = await send("I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.");
  assert.match(home, /Karsana/i);
  assert.doesNotMatch(home, /\/sell|iPhone/i);
  assert.deepEqual(await drafts(), before);
  assert.deepEqual(await db.query("SELECT id FROM merchants"), []);
});

test("signed rental interest after Nearby areas uses the saved search without turning on alerts", async t => {
  const db = openTestDatabase();
  const env = readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true",
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ routeId: "commerce-primary", tenantId: "neo",
      homesTenantId: "neo-homes", catalogue: "local", accountId: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      addressId: source.META_WHATSAPP_PHONE_NUMBER_ID }),
  });
  const start = customerServer(env);
  let app: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await app?.close(); await db.close(); });
  await runMigrations(db);
  app = await start(db);
  const phone = "+2348100101296";
  const results = await app.send(phone, "I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.");
  assert.ok(results.controls?.type === "button");
  const nearby = results.controls.buttons.find(b => b.title === "Nearby areas");
  assert.ok(nearby);
  assert.match((await app.send(phone, nearby)).text, /which nearby area/i);
  const question = "Okay, do you have my interest registered? And you message me when it becomes available";
  // Age only this fixture's history, leaving the outbox and its leases on real time.
  const earlier = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  await db.execute("UPDATE homes_search_subscriptions SET created_at=$1, updated_at=$1", [earlier]);
  await db.execute("UPDATE inbox_events SET created_at=$1, occurred_at=$1", [earlier]);
  const later = await app.send(phone, question);
  assert.match(later.text, /home search is for.*Karsana.*alerts.*unavailable/is);

  // Recheck the signed receipt with delivery available. Only the matching provider may offer the next step.
  const { payload } = await getInboxEvent<WhatsAppInboundWebhookEvent>(db, later.inboxEventId);
  const owner = await findUserByPhoneNumber(db, phone);
  assert.ok(owner);
  const sessionId = (await db.queryOne<{ id: string }>("SELECT id FROM chat_sessions WHERE user_id=$1", [owner.id]))!.id;
  for (const name of ["mock", "meta"]) {
    const turn = await preparePrivateTurn(db, payload, new Date().toISOString(), {
      stagingCommerceEnv: env, privateTurnsEnabled: true, privateHomesRoute: privateHomesRoute(env),
      inboxEvent: { id: later.inboxEventId }, provider: { name }, propertyDeliveryAvailable: async () => true,
      focus: { sessionId },
    }, "request_home_alert");
    assert.ok(turn);
    const reply = await db.transaction(tx => turn(tx, owner.id, { sessionId }));
    assert.match(reply.body ?? "", name === "meta" ? /Choose Notify me to review alerts\. Alerts are still off/i : /unavailable/i);
  }
  assert.deepEqual(await db.query("SELECT status, notification_consent FROM homes_search_subscriptions"),
    [{ status: "draft", notification_consent: false }]);
  assert.deepEqual(await db.query("SELECT id FROM homes_search_events WHERE event_type='commerce_watch_registered'"), []);
});

test("signed sale cancellation keeps a reminder review independent", async t => {
  const db = openTestDatabase();
  await runMigrations(db);
  const app = await customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true" }))(db);
  t.after(async () => { await app.close(); await db.close(); });
  const phone = "+2348100101281";
  const send = (input: string | { id: string; title: string }) => app.send(phone, input);
  const button = (reply: Awaited<ReturnType<typeof send>>, title: string) => {
    assert.ok(reply.controls?.type === "button", reply.text);
    const choice = reply.controls.buttons.find(b => b.title === title);
    assert.ok(choice, title);
    return choice;
  };
  const sale = "I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.";
  const reminder = await send("Remind me in ten minutes to drink water.");
  const discard = button(reminder, "Cancel");
  const first = await send(sale);
  const cancel = button(first, "Cancel listing");
  assert.doesNotMatch(first.text, /shop|merchant|Type Cancel|https?:/i);
  assert.match(first.text, /Save these details/);
  const question = await send("Cancel");
  assert.match(question.text, /which.*cancel/i);
  assert.equal(button(question, "Cancel review").id, discard.id);
  assert.equal(button(question, "Cancel listing").id, cancel.id);
  assert.match((await send(cancel)).text, /closed this prompt/i);
  assert.equal(button(await send("Show pending reminders"), "Cancel").id, discard.id);
  const next = button(await send(sale), "Cancel listing");
  assert.notEqual(next.id, cancel.id);
  for (const stale of [await send(cancel), await app.send(phone, next, true), await app.send("+2348100101282", next), await send(next.id)]) {
    assert.doesNotMatch(stale.text, /closed this prompt|drink water|iPhone/i);
  }
  assert.equal(button(await send("Cancel"), "Cancel listing").id, next.id);
  await send(discard);
  assert.match((await send("Cancel")).text, /closed this prompt/i);
  assert.match((await send("Show pending reminders")).text, /No reminder/i);
  await send("Remind me in ten minutes to stretch.");
  await send(sale);
  assert.match((await send("Cancel listing")).text, /closed this prompt/i);
  const stretch = await send("Show pending reminders");
  assert.match(stretch.text, /stretch/i);
  const final = button(await send(sale), "Cancel listing");
  assert.match((await send(button(stretch, "Confirm reminder"))).text, /reminder saved/i);
  assert.match((await send(final)).text, /closed this prompt/i);
  const expired = button(await send(sale), "Cancel listing");
  await db.execute("UPDATE chat_sessions SET last_message_at=$1 WHERE phone_number=$2", [new Date(Date.now() - 3600000).toISOString(), phone]);
  assert.doesNotMatch((await send(expired)).text, /closed this prompt/i);
  assert.deepEqual(await db.query("SELECT reference FROM neo_personal_items"), []);
  assert.deepEqual(await db.query("SELECT reference FROM personal_web_submissions"), []);
});

test("signed private sale previews, saves with consent, edits and confirms discard", async t => {
  const db = openTestDatabase();
  await runMigrations(db);
  const app = await customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true" }))(db);
  t.after(async () => { await app.close(); await db.close(); });
  const phone = "+2348100101285";
  const send = (input: string | { id: string; title: string }) => app.send(phone, input);
  const button = (reply: Awaited<ReturnType<typeof send>>, title: string) => {
    assert.ok(reply.controls?.type === "button", reply.text);
    const choice = reply.controls.buttons.find(b => b.title === title);
    assert.ok(choice, title);
    return choice;
  };
  const drafts = () => db.query<{ facts: Record<string, unknown>; state: string }>("SELECT facts, state FROM neo_personal_items");
  const sale = "I want to sell my iPhone 13, 128GB, fairly used, for ₦350,000 around Tanke, Ilorin.";
  const preview = await send(sale);
  for (const detail of ["iPhone 13", "128GB", "used", "350,000", "Tanke", "Ilorin"]) assert.ok(preview.text.includes(detail), preview.text);
  const save = button(preview, "Save private draft");
  await app.send("+2348100101286", save);
  await app.send(phone, save, true);
  await send(save.id);
  assert.deepEqual(await drafts(), []);
  const saved = await send(save);
  assert.match(saved.text, /private draft/i);
  const old = button(saved, "Cancel listing");
  await send(save);
  assert.equal((await drafts()).length, 1);
  assert.match((await send("Actually make it ₦330k.")).text, /330,000/);
  assert.match((await send("It’s 256GB.")).text, /256GB/);
  assert.match((await send("The battery health is 89%.")).text, /89%/);
  const edited = await send("There’s a small crack at the back.");
  assert.match(edited.text, /small crack at the back/);
  await send(old);
  const review = await send(button(edited, "Review listing"));
  assert.ok(review.text.includes(source.APP_URL + "/sell/items/"));
  assert.doesNotMatch(review.text.split("/sell/items/")[1]!.split(/\s/)[0]!, /[?#]|iPhone|Tanke/);
  const [draft] = await drafts();
  assert.equal(draft.state, "draft");
  assert.deepEqual(draft.facts, { name: "iPhone 13", storageGB: 256, condition: "used", priceKobo: 33000000,
    area: "Tanke Ilorin", batteryHealthPercent: 89, faults: ["a small crack at the back"] });
  const confirm = await send(button(review, "Cancel listing"));
  assert.equal((await drafts())[0].state, "draft");
  await send(button(confirm, "Discard draft"));
  assert.equal((await drafts())[0].state, "withdrawn");
  assert.deepEqual(await db.query("SELECT id FROM personal_web_reviews"), []);
});

test("signed reminder management after selling and searching for housing", async t => {
  const db = openTestDatabase();
  const start = customerServer(readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true",
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ routeId: "commerce-primary", tenantId: "neo",
      homesTenantId: "neo-homes", catalogue: "local", accountId: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      addressId: source.META_WHATSAPP_PHONE_NUMBER_ID }) }));
  let server: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await server?.close(); await db.close(); });
  await runMigrations(db);
  let app = server = await start(db);
  const send = async (text: string) => (await app.send("+2348100101296", text)).text;
  await send("Remind me in two minutes to drink water.");
  assert.match(await send("Confirm reminder"), /reminder saved/i);
  assert.match(await send("I want to sell my phone"), /sell/i);
  assert.match(await send("I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year."), /Karsana/i);
  await app.close();
  app = server = await start(db);
  for (const text of ["Cancel only my reminder.", "Pause only that reminder."]) {
    assert.match(await send(text), /Your reminders.*drink water/is);
    assert.deepEqual(await db.query("SELECT state FROM neo_tasks"), [{ state: "running" }]);
  }
  for (const action of ["Pause", "Resume", "Change", "Cancel"] as const) {
    assert.match(await send(action + " that reminder"), /Your reminders.*drink water/is);
    assert.match(await send("Reminder 1"), /drink water/i);
    if (action === "Change") {
      await send("Reschedule");
      const due = async () => (await db.query<{ next_due_at: Date }>("SELECT next_due_at FROM neo_task_wake_rules WHERE status='active'"))[0].next_due_at;
      const previous = await due();
      const startTime = Date.now();
      const review = await send("in five minutes");
      assert.match(review, /drink water.*Confirm/is);
      const reviewed = Date.now();
      assert.deepEqual(await due(), previous);
      assert.match(await send("Confirm reminder"), /saved/i);
      const updated = (await due()).getTime();
      assert.ok(updated >= startTime + 300_000 && updated <= reviewed + 300_000);
    } else {
      assert.match(await send(action + " reminder"), { Pause: /paused/i, Resume: /saved/i, Cancel: /cancelled/i }[action]);
    }
  }
  assert.deepEqual(await db.query("SELECT state FROM neo_tasks"), [{ state: "cancelled" }]);
});
