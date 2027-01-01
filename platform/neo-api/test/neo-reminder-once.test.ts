import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { recordReminderBudget, stagingReminderBudgetPermission, stagingReminderDelivery,
  type ReminderBudget } from "../src/entry/item-alert-budget";
import { composeReminderDelivery } from "../src/entry/reminder-delivery";
import { createAppServer } from "../src/entry/dev-server";
import { neoTaskWakeOutbox, sweepNeoTaskWakes } from "../src/neo-core/task-wakes";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { dispatchNotification } from "../src/shared/notifications/dispatch";
import { notificationRouteBinding } from "../src/shared/notifications/preferences";
import { channelRoutesById, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { recordProviderCertification, requiredCertificationChecks } from "../src/shared/provider-certification";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { insertFixtureUser } from "./canonical-participant-fixture";

// The signed conversation is the one in reminder-acceptance.test.ts. Confirmation runs on a test route; the send then
// runs through the staging composition a deployment would build, with a stub in place of Meta.
const phone = "+2348000000961";
const otherPhone = "+2348000000962";
const request = "Remind me in 2 minutes to drink water.";

async function conversation(t: TestContext, permitted = true) {
  const url = testPostgresDatabaseUrl();
  const schema = "neo_test_" + randomUUID().replaceAll("-", "");
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  let shutdown = async () => {};
  t.after(async () => { await shutdown(); await db.close(); });
  await runMigrations(db);
  await insertFixtureUser(db, "customer", phone);

  const secret = randomUUID();
  const env: RuntimeEnv = {
    APP_ENV: "test", APP_URL: "http://127.0.0.1", DATABASE_URL: url, AUTH_SESSION_SECRET: randomUUID(), PROCESS_ROLE: "all",
    META_APP_SECRET: secret, META_WHATSAPP_PHONE_NUMBER_ID: "30001", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "40001",
    NEO_NOTIFICATION_DISPATCH_ENABLED: true, NEO_WHATSAPP_ACCOUNT_TIMEZONE: "Africa/Lagos",
    MOCK_WHATSAPP_PROVIDER: true, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true,
    MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, RUN_LIVE_INTEGRATION_TESTS: false,
  };
  const parser = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "fixture", phoneNumberId: "30001" });
  const sent: WhatsAppOutboundMessage[] = [];
  const provider: WhatsAppProvider = {
    name: "mock", verifyWebhookSignature: parser.verifyWebhookSignature,
    parseInboundWebhook: parser.parseInboundWebhook, parseInboundWebhookBatch: parser.parseInboundWebhookBatch,
    sendMessage(message) {
      assert.equal(message.toPhoneNumber, phone);
      sent.push(message);
      return { providerMessageId: "wamid." + randomUUID() };
    },
  };
  async function listen(pool: typeof db) {
    const server = createAppServer({ db: pool, env, whatsappProvider: provider, savedRequestsEnabled: true,
      privateTurnsEnabled: true, reminderDeliveryPermission: permitted ? { routeId: "commerce-primary" } : undefined });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const stop = () => new Promise<void>(resolve => server.close(() => resolve()));
    const cleanup = shutdown;
    shutdown = async () => { if (server.listening) await stop(); await cleanup(); };
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}/webhooks/whatsapp`;
  }
  let endpoint = await listen(db);
  let timestamp = Math.floor(Date.now() / 1000) - 20;
  let received = 0;
  async function send(input: string | { id: string; title: string }) {
    const message = typeof input === "string" ? { type: "text", text: { body: input } }
      : { type: "interactive", interactive: { type: "button_reply", button_reply: input } };
    const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "40001", changes: [{
      field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "30001" },
        messages: [{ id: "wamid." + randomUUID(), timestamp: String(++timestamp), from: phone.slice(1), ...message }] },
    }] }] });
    const start = sent.length;
    const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
    const response = await fetch(endpoint, { method: "POST", body,
      headers: { "Content-Type": "application/json", "x-hub-signature-256": signature } });
    assert.equal(response.status, 200, await response.text());
    // The mock can see a reply before the enclosing inbox transaction commits.
    received++;
    for (let i = 0; i < 200; i++) {
      const row = await db.queryOne<{ count: number }>(
        "SELECT count(*)::int AS count FROM inbox_events WHERE status='completed'");
      if (row?.count === received) break;
      if (i === 199) assert.fail("Signed inbound did not complete");
      await delay(50);
    }
    const reply = sent[start];
    assert.ok(reply, `No reply to ${typeof input === "string" ? input : input.title}`);
    t.diagnostic(reply.body ?? reply.interactive?.body ?? reply.messageType);
    return reply;
  }

  async function restart() {
    await shutdown();
    const fresh = openDatabase(url, { schema, dropSchemaOnClose: false });
    shutdown = () => fresh.close();
    return fresh;
  }
  return { db, env, send, restart };
}


for (const scenario of ["the confirmed task", "a second reminder", "another account approved", "another number's route"] as const) {
  test(`one-time approval with a signed confirmation: ${scenario}`, async t => {
    const chat = await conversation(t);
    const base = channelRoutesById(whatsappRouteDirectoryFromEnv(chat.env)).get("commerce-primary")!;
    const route = defineChannelRoute({ ...base, environment: "staging" });
    await insertFixtureUser(chat.db, "other", otherPhone);
    const manager = (await resolveCanonicalParticipant(chat.db,
      canonicalEntryFromVerifiedRoute(route, "+2348019700021")!))!.userId;
    const payer = (await createNeoWorkspace(chat.db, { actorUserId: manager, name: "Payer", environment: "staging" })).id;
    const start = Date.now();
    const approval: ReminderBudget = {
      reference: "once-1", approvedByUserId: manager, payerWorkspaceId: payer, environment: "staging", routeId: route.routeId,
      routeBinding: notificationRouteBinding(scenario === "another number's route"
        ? defineChannelRoute({ ...route, addressId: "39999" }) : route),
      categories: ["service"], period: "day", capMinor: 926, once: { recipient: scenario === "another account approved" ? otherPhone : phone },
      effectiveAt: new Date(start - 60_000).toISOString(), expiresAt: new Date(start + 3_600_000).toISOString(),
    };
    assert.equal(await recordReminderBudget(chat.db, approval), true);

    const [confirm] = ((await chat.send(request)).interactive as { buttons: { id: string; title: string }[] }).buttons;
    assert.equal(confirm!.title, "Confirm reminder");
    assert.deepEqual(await chat.db.query("SELECT id FROM neo_tasks"), []);
    await chat.send(confirm!);
    if (scenario === "a second reminder") {
      const review = await chat.send("Remind me in 3 minutes to stretch.");
      await chat.send((review.interactive as { buttons: { id: string; title: string }[] }).buttons[0]!);
    }

    const db = await chat.restart();
    const tasks = await db.query<{ id: string; next_due_at: Date }>(
      "SELECT t.id, r.next_due_at FROM neo_tasks t JOIN neo_task_wake_rules r ON r.task_id=t.id ORDER BY r.next_due_at");
    assert.equal(tasks.length, scenario === "a second reminder" ? 2 : 1);
    const now = tasks.at(-1)!.next_due_at.toISOString();
    await db.execute("UPDATE neo_notification_windows SET route_binding=$1 WHERE participant_id='customer'",
      [notificationRouteBinding(route)]);
    const target = { environment: "staging-fixture", provider: "meta" as const, capability: "whatsapp" as const,
      adapterVersion: "test", callbackUrl: "https://example.invalid/webhooks/whatsapp",
      credentialVersion: route.operationalProfile.credentialVersion };
    const at = new Date().toISOString();
    const until = new Date(start + 3_600_000).toISOString();
    await recordProviderCertification(db, {
      actor: { actorType: "system", actorId: "fixture" }, target, idempotencyKey: randomUUID(),
      startedAt: at, completedAt: at, expiresAt: until,
      checks: requiredCertificationChecks("whatsapp").map(name => ({ name, status: "passed" as const, observedAt: at, evidence: { drill: name } })),
    });
    await db.execute(
      `INSERT INTO neo_cost_rates (id, provider, product, model, operation, market, category, unit, currency, effective_at,
         tiers, monthly_free_units, source_url, verified_on, confidence, expires_at)
       VALUES ($1,'meta','whatsapp','','send','NG','service','message','NGN',$2,$3::jsonb,0,
         'https://pricing.example.test/rates',$4,'verified',$5)`,
      [randomUUID(), new Date(start - 3_600_000).toISOString(), JSON.stringify([{ from: "0", minorPerUnit: "926" }]),
        at.slice(0, 10), until]);
    const env = {
      ...chat.env, APP_ENV: "staging", PROVIDER_CERTIFICATION_ENVIRONMENT: target.environment, MOCK_WHATSAPP_PROVIDER: false,
      NEO_TASK_WAKE_PRODUCTION_ENABLED: true, STAGING_OPEN_ACCESS_ENABLED: false,
      STAGING_ALLOWED_RECIPIENT_PHONES: [phone, otherPhone], CLOSED_BETA_PHONE_NUMBERS: [phone, otherPhone],
    } as RuntimeEnv;
    const sends: WhatsAppOutboundMessage[] = [];
    const provider = { name: "meta", async sendMessage(message: WhatsAppOutboundMessage) {
      sends.push(message);
      return { providerMessageId: "wamid." + randomUUID() };
    } } as unknown as WhatsAppProvider;
    const delivery = composeReminderDelivery(db, env, new Map([[route.routeId, route]]), new Map([[route.routeId, provider]]),
      new Map([[route.routeId, target]]),
      stagingReminderDelivery(undefined, stagingReminderBudgetPermission(env, JSON.stringify(approval))));
    if (scenario === "another number's route") {
      // The composition itself refuses an approval bound to another number.
      assert.equal(delivery, undefined);
      return;
    }
    assert.ok(delivery);
    await sweepNeoTaskWakes(db, now);
    for (let i = 0; i < 6; i++) {
      await runDurableWorkerOnce(db, {
        inbox: () => assert.fail("Unexpected inbound message"), taskWakeOutbox: neoTaskWakeOutbox,
        notificationsEnabled: delivery.scope,
        outbox: command => dispatchNotification(db, command, { ...delivery.runtime, clock: () => now }),
      }, { now, workerId: "reminder-once" });
    }
    const holds = await db.query("SELECT reserved_ngn_minor::int AS minor FROM neo_cost_reservations");
    if (scenario !== "the confirmed task") {
      assert.equal(sends.length, 0);
      assert.deepEqual(holds, []);
      return;
    }
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.toPhoneNumber, phone);
    assert.match(JSON.stringify(sends[0]), /drink water/i);
    assert.deepEqual(holds, [{ minor: 926 }]);
    assert.deepEqual(await db.query("SELECT state FROM neo_notification_attempts"), [{ state: "accepted" }]);
  });
}
