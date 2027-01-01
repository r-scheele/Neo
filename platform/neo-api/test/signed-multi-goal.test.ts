import "./support/block-network";
import { certifyPropertyRoute } from "./property-certification-fixture";
import { configuredStagingWhatsAppRoute } from "../src/shared/whatsapp-routing";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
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
        assert.equal(sent.length, before + 1);
        assert.equal(reply?.toPhoneNumber, phone, String(input));
        return { inboxEventId, text: reply?.body ?? reply?.interactive?.body ?? "", controls: reply?.interactive };
      },
    };
  };
}

test("signed apartment, shopping and reminder turns stay separate across worker restart", async t => {
  const original = openTestDatabase();
  const env = readEnv({ ...source, STAGING_PRIVATE_TURNS_ENABLED: "true",
    STAGING_PRIVATE_HOMES_ROUTE: JSON.stringify({ routeId: "commerce-primary", tenantId: "neo",
      homesTenantId: "neo-homes", catalogue: "local", accountId: source.META_WHATSAPP_BUSINESS_ACCOUNT_ID,
      addressId: source.META_WHATSAPP_PHONE_NUMBER_ID }),
  });
  const start = customerServer(env);
  let db = original;
  let app: Awaited<ReturnType<typeof start>> | undefined;
  t.after(async () => { await app?.close(); if (db !== original) await db.close(); await original.close(); });
  await runMigrations(db);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T10:00:00Z") });
  await certifyPropertyRoute(db, env, configuredStagingWhatsAppRoute(env), "meta", new Date().toISOString());
  app = await start(db);
  const snapshot = async () => ({
    goals: await db.query("SELECT goal_type,status,checkpoint FROM conversation_goals ORDER BY created_at"),
    shadow: await db.query("SELECT goal_type,status,checkpoint FROM conversation_shadow_goals ORDER BY created_at"),
    confirmations: await db.query("SELECT domain,action_type,status FROM platform_pending_confirmations ORDER BY created_at"),
    reviews: await db.query("SELECT action,status FROM neo_demand_reviews ORDER BY created_at"),
    shopping: await db.query("SELECT id,state,version,requirements FROM neo_demand_requests"),
    homes: await db.query("SELECT id,area_label,max_rent_minor_units,notification_consent,status FROM homes_search_subscriptions"),
    reminders: await db.query(`SELECT r.task_id,t.state,t.goal_id,r.request,w.status,w.next_due_at FROM neo_reminders r
      JOIN neo_tasks t ON t.id=r.task_id LEFT JOIN neo_task_wake_rules w ON w.task_id=r.task_id`),
  });
  async function send(input: string | { id: string; title: string }) {
    t.mock.timers.tick(1000);
    const { text, controls } = await app!.send("+2348100101296", input);
    const buttons = controls?.type === "button" ? controls.buttons : [];
    const state = await snapshot();
    t.diagnostic(JSON.stringify({ input: typeof input === "string" ? input : input.title, text,
      buttons: buttons.map(b => b.title), ...state }));
    return { text, buttons, state };
  }
  const tap = async (turn: Awaited<ReturnType<typeof send>>, title: string) => {
    const button = turn.buttons.find(b => b.title === title);
    assert.ok(button, turn.text);
    return send(button);
  };
  const search = await send("I’m looking for a one-bedroom apartment in Karsana under ₦3 million per year.");
  await send("Save request: headphones");
  const shopping = await tap(await send("used, Tanke only, under ₦60k"), "Confirm");
  const saved = await tap(await send("Remind me in ten minutes to drink water."), "Confirm reminder");
  const back = await send("Any updates on the apartment?");
  const alert = await send("Please create an alert for this.");
  const budget = await send("Change my apartment budget to ₦3,500,000 a year.");
  const edited = budget.buttons.some(b => b.title === "Confirm rent") ? await tap(budget, "Confirm rent") : budget;
  const cancel = await send("Cancel my shopping request.");
  const after = cancel.buttons.some(b => b.title === "Confirm") ? await tap(cancel, "Confirm") : cancel;
  const schema = await db.queryOne<{ name: string }>("SELECT current_schema() AS name");
  assert.ok(schema);
  await app.close();
  app = undefined;
  db = openDatabase(testPostgresDatabaseUrl(), { schema: schema.name, dropSchemaOnClose: false });
  app = await start(db);
  const restarted = await snapshot();
  t.diagnostic(JSON.stringify({ restart: restarted }));
  const next = await send("Any updates on the apartment?");
  assert.equal(search.state.homes.length, 1);
  assert.equal(shopping.state.shopping[0]?.state, "active");
  assert.equal(saved.state.reminders.length, 1);
  assert.match(back.text, /Karsana/);
  assert.match(alert.text, /Karsana/);
  assert.equal(alert.state.homes[0]?.notification_consent, false);
  assert.deepEqual(budget.state.homes, alert.state.homes);
  assert.deepEqual(cancel.state.shopping, shopping.state.shopping);
  assert.deepEqual(after.state.reminders, saved.state.reminders);
  assert.deepEqual(restarted, after.state);
  assert.deepEqual(next.state.reminders, saved.state.reminders);
  assert.ok(budget.buttons.some(b => b.title === "Confirm rent"), budget.text);
  assert.equal(edited.state.homes[0]?.id, search.state.homes[0]?.id);
  assert.equal(Number(edited.state.homes[0]?.max_rent_minor_units), 350000000);
  assert.ok(cancel.buttons.some(b => b.title === "Confirm"), cancel.text);
  assert.equal(after.state.shopping[0]?.state, "cancelled");
  assert.match(next.text, /Karsana.*3,500,000/s);
});
