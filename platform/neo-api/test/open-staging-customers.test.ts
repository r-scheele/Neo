import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { createUser, findUserByPhoneNumber } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { commerceWhatsAppAccessPolicy } from "../src/shared/closed-beta";
import { createCertifiedWhatsAppProvider, providerCertificationGate, providerCertificationTargetsFromEnv } from "../src/shared/provider-certification";
import { createMetaWhatsAppProviderFromEnv } from "../src/shared/whatsapp-provider";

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

test("open staging keeps two new WhatsApp customers separate across follow-up, confirmation and restart", async t => {
  const env = readEnv(source);
  assert.equal(env.STAGING_ALLOWED_RECIPIENT_PHONES?.length ?? 0, 0);
  assert.equal(env.CLOSED_BETA_PHONE_NUMBERS?.length ?? 0, 0);
  const buyer = "+2348100101201";
  const seller = "+2348100101202";
  const db = openTestDatabase();
  let app: Awaited<ReturnType<typeof start>> | undefined;
  let restarted: typeof db | undefined;
  t.after(async () => {
    await app?.close();
    await restarted?.close();
    await db.close();
  });
  await runMigrations(db);
  assert.deepEqual(await db.query("SELECT id FROM users WHERE phone_number IN ($1,$2)", [buyer, seller]), []);
  const sent: WhatsAppOutboundMessage[] = [];
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  async function start(connection: typeof db) {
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
      async send(phone: string, input: string | { id: string; title: string }) {
        const payload = typeof input === "string" ? { type: "text", text: { body: input } }
          : { type: "interactive", interactive: { type: "button_reply", button_reply: input } };
        const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
          changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: source.META_WHATSAPP_PHONE_NUMBER_ID },
            messages: [{ id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: phone.slice(1), ...payload }] } }] }] });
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
        return { text: reply?.body ?? reply?.interactive?.body ?? "", controls: reply?.interactive };
      },
    };
  }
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
  assert.doesNotMatch((await app.send(seller, "Abeg help me sell this phone.")).text, /https?:|published successfully/i);
  assert.deepEqual(await db.query("SELECT reference FROM neo_personal_items WHERE state='published'"), []);
});

test("open staging sends a staff sign-in link only for a live challenge to an admin who just messaged", async t => {
  const env = readEnv(source);
  const db = openTestDatabase();
  const sent: WhatsAppOutboundMessage[] = [];
  const { verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch } = createMetaWhatsAppProviderFromEnv(env);
  await runMigrations(db);
  let working = true;
  const server = createAppServer({ db, env, workerEnabled: () => working, whatsappProvider: {
    name: "meta", verifyWebhookSignature, parseInboundWebhook, parseInboundWebhookBatch,
    sendMessage(message) { sent.push(message); return { providerMessageId: "wamid." + randomUUID() }; },
  } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); });
  const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const suffix = String(Date.now()).slice(-6);
  const admin = "+2348101" + suffix, silent = "+2348102" + suffix, customer = "+2348103" + suffix;
  await createUser(db, { phoneNumber: admin, roles: ["super_admin"] });
  await createUser(db, { phoneNumber: silent, roles: ["super_admin"] });
  const roles = () => Promise.all([admin, silent, customer].map(async phone => (await findUserByPhoneNumber(db, phone))?.roles));
  async function says(phone: string, phoneNumberId = source.META_WHATSAPP_PHONE_NUMBER_ID) {
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: phoneNumberId },
        messages: [{ id: "wamid." + randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), from: phone.slice(1), type: "text", text: { body: "Hello" } }] } }] }] });
    const signature = "sha256=" + createHmac("sha256", source.META_APP_SECRET).update(body).digest("hex");
    const response = await fetch(origin + "/webhooks/whatsapp", { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature }, body });
    assert.equal(response.status, 200);
    const { inboxEventId } = await response.json() as { inboxEventId: string };
    for (let i = 0; i < 150 && !await db.queryOne("SELECT id FROM inbox_events WHERE id=$1 AND status='completed'", [inboxEventId]); i++) await delay(100);
  }
  const links = (phone: string) => sent.filter(m => m.toPhoneNumber === phone && m.interactive?.type === "cta_url" && m.interactive.url.includes("/admin/verify"));
  async function claim(phone: string) {
    await fetch(origin + "/admin/claim", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ phoneNumber: phone }) });
    const command = () => db.queryOne<{ status: string }>("SELECT status FROM outbox_commands WHERE aggregate_id=$1 AND idempotency_key LIKE 'admin-challenge:%' ORDER BY created_at DESC LIMIT 1", [phone]);
    for (let i = 0; i < 100; i++) {
      const row = await command();
      if (!row || row.status !== "pending" && row.status !== "processing") return row?.status;
      await delay(100);
    }
  }
  await says(admin);
  await says(customer);
  const before = await roles();
  assert.equal(await claim(admin), "completed");
  assert.equal(links(admin).length, 1);
  assert.equal(await claim(customer), undefined);
  assert.equal(await claim(silent), "dead_letter");
  assert.equal(links(customer).length + links(silent).length, 0);
  assert.deepEqual(await roles(), before);

  // The same provider rule, one broken condition at a time. Nothing but the original queued link gets through.
  const real = links(admin)[0]!;
  const context = real.commandContext!;
  const provider = createCertifiedWhatsAppProvider(db, { name: "meta", verifyWebhookSignature, parseInboundWebhook,
    sendMessage: () => ({ providerMessageId: "wamid." + randomUUID() }) },
    providerCertificationGate(env, providerCertificationTargetsFromEnv(env, { whatsapp: "meta", payment: "mock", logistics: "mock", payout: "mock" }).whatsapp),
    commerceWhatsAppAccessPolicy(env));
  const refused = async (message: WhatsAppOutboundMessage, why: string) =>
    await assert.rejects(async () => { await provider.sendMessage(message); }, /certification/, why);
  const url = (value: string) => ({ ...real, interactive: { ...real.interactive as { type: "cta_url"; body: string; buttonText: string; url: string }, url: value } });
  // Stop the worker so it does not pick the command up again while the test holds it as dispatching.
  working = false;
  await delay(1500);
  await db.execute("UPDATE outbox_commands SET status='processing' WHERE id=$1", [context.commandId]);
  await provider.sendMessage(real);
  const link = (real.interactive as { url: string }).url;
  await refused(url(link + "&next=https://elsewhere.example.test"), "extra parameter");
  await refused(url(link.replace(env.APP_URL, "https://elsewhere.example.test")), "other origin");
  await refused({ ...real, body: "Pay here" }, "other text");
  await refused({ ...real, commandContext: undefined }, "not queued");
  await refused({ ...real, commandContext: { ...context, idempotencyKey: "admin-challenge:other:whatsapp_response:0" } }, "other challenge");
  await refused({ ...real, toPhoneNumber: silent }, "other admin");
  await refused({ ...real, channelAddress: { businessAccountId: "40001", phoneNumberId: "30001" } }, "addressed send");
  await refused({ ...real, messageType: "text", interactive: undefined }, "plain message");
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
