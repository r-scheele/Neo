import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { composeReminderDelivery } from "../src/entry/reminder-delivery";
import { neoTaskWakeOutbox, sweepNeoTaskWakes } from "../src/neo-core/task-wakes";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { dispatchNotification } from "../src/shared/notifications/dispatch";
import { reminderDeliveryStatus } from "../src/shared/notifications/reminders";
import { channelRoutesById } from "../src/shared/platform/channel-routing";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import type { RuntimeEnv } from "../src/shared/env";
import type { WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { insertFixtureUser } from "./canonical-participant-fixture";

const phone = "+2348000000961";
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
  let passes = 0;
  async function listen(pool: typeof db) {
    const server = createAppServer({ db: pool, env, onWorkerStateChange(running) { if (!running) passes++; }, whatsappProvider: provider, savedRequestsEnabled: true,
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
  async function reopen(pool: typeof db, now: number) {
    t.mock.timers.enable({ apis: ["Date"], now });
    timestamp = Math.floor(now / 1000);
    endpoint = await listen(pool);
  }
  return { db, env, provider, send, restart, reopen, sent, passes: () => passes };
}

function controls(reply: WhatsAppOutboundMessage) {
  const prompt = reply.interactive;
  assert.ok(prompt?.type === "button", "Expected native reminder buttons");
  assert.match(prompt.body, /drink water/i);
  assert.match(prompt.body, /one-time reminder/i);
  assert.deepEqual(prompt.buttons.map(b => b.title), ["Confirm reminder", "Change time", "Cancel"]);
  assert.equal(new Set(prompt.buttons.map(b => b.id)).size, 3);
  return prompt.buttons;
}

const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", hour: "2-digit", minute: "2-digit" });

for (const condition of ["disabled at review", "outside the service window"]) {
  test(`native controls warn when delivery is unavailable: ${condition}`, async t => {
    const disabled = condition === "disabled at review";
    const chat = await conversation(t, !disabled);
    const start = Date.now();
    const review = await chat.send(disabled ? request : "Remind me in 25 hours to drink water.");
    const reviewed = Date.now();
    const [confirm] = controls(review);
    const saved = await chat.send(confirm);
    const rows = await chat.db.query<{ next_due_at: Date }>(
      "SELECT next_due_at FROM neo_tasks t LEFT JOIN neo_task_wake_rules r ON t.id=r.task_id");
    assert.equal(rows.length, 1);
    const requestedAt = rows[0].next_due_at.getTime() - (disabled ? 120_000 : 25 * 3600_000);
    assert.ok(requestedAt >= start && requestedAt <= reviewed);
    for (const reply of [review, saved]) {
      assert.match(reply.body ?? reply.interactive?.body ?? "", /unavailable|cannot message|may not reach|can't send|can’t send|outside.*window/i);
    }
  });
}

test("cancelling a changed review makes both confirmation buttons obsolete", async t => {
  const { db, send } = await conversation(t);
  const [original, change] = controls(await send(request));
  await send(change);
  const revised = await send("in 5 minutes");
  const [replacement, , cancel] = controls(revised);
  await send(cancel);
  await send(original);
  await send(replacement);
  assert.deepEqual(await db.query("SELECT id FROM neo_tasks"), []);
  assert.deepEqual(await db.query("SELECT id FROM neo_task_wake_rules"), []);
});

for (const scenario of ["restart", "change time", "reschedule", "cancel saved", "STOP", "window closed", "route disabled", "timeout",
  "typed Done", "typed Snooze 15 mins", "typed Reschedule"] as const) {
  test(`signed drink-water reminder: ${scenario}`, async t => {
    const chat = await conversation(t);
    let start = Date.now();
    let review = await chat.send(request);
    let [confirm, change] = controls(review);
    assert.doesNotMatch(review.interactive?.body ?? "", /unavailable|cannot message|may not reach/i);
    if (scenario === "change time") {
      await chat.send(change);
      start = Date.now();
      review = await chat.send("in 5 minutes");
      [confirm] = controls(review);
    }
    const reviewed = Date.now();
    assert.deepEqual(await chat.db.query("SELECT id FROM neo_tasks"), []);
    const saved = await chat.send(confirm);
    assert.match(saved.body ?? saved.interactive?.body ?? "", /saved/i);
    if (scenario === "restart") {
      await chat.send(confirm);
      const list = await chat.send("Show my reminders.");
      assert.match(list.body ?? list.interactive?.body ?? "", /drink water/i);
    }
    if (scenario === "cancel saved") {
      await chat.send("Show my reminders");
      await chat.send("Reminder 1");
      await chat.send("Cancel reminder");
      const db = await chat.restart();
      assert.deepEqual(await db.query("SELECT state FROM neo_tasks"), [{ state: "cancelled" }]);
      assert.equal((await sweepNeoTaskWakes(db, new Date(reviewed + 120_000).toISOString())).queued, 0);
      return;
    }
    if (scenario === "STOP") await chat.send("STOP");

    // The web worker and its timers have stopped. A new pool sees only committed data.
    const db = await chat.restart();
    const tasks = await db.query<{ next_due_at: Date }>(
      `SELECT r.next_due_at FROM neo_tasks t LEFT JOIN neo_task_wake_rules r ON r.task_id=t.id
       WHERE t.participant_id='customer'`);
    assert.equal(tasks.length, 1);
    const due = tasks[0].next_due_at;
    const offset = scenario === "change time" ? 300_000 : 120_000;
    assert.ok(due && due.getTime() >= start + offset && due.getTime() <= reviewed + offset);
    assert.ok(review.interactive?.body?.includes(clock.format(due)), "Expected the scheduled Lagos time");

    const now = due.toISOString();
    if (scenario === "window closed") {
      await db.execute("UPDATE neo_notification_windows SET last_inbound_at=$1 WHERE participant_id='customer'",
        [new Date(due.getTime() - 24 * 3600_000).toISOString()]);
    }
    const attempts: WhatsAppOutboundMessage[] = [];
    const provider = { ...chat.provider, sendMessage(message: WhatsAppOutboundMessage) {
      attempts.push(message);
      if (scenario === "timeout") throw new Error("socket timeout");
      return { providerMessageId: "wamid." + randomUUID() };
    } };
    const routeId = "commerce-primary";
    const routes = channelRoutesById(whatsappRouteDirectoryFromEnv(chat.env));
    const delivery = composeReminderDelivery(db, chat.env, routes, new Map([[routeId, provider]]), new Map(),
      scenario === "route disabled" ? undefined : { routeId });
    const tick = (at = now) => runDurableWorkerOnce(db, {
      inbox: () => assert.fail("Unexpected inbound message"),
      taskWakeOutbox: neoTaskWakeOutbox,
      notificationsEnabled: delivery?.scope ?? false,
      outbox: command => {
        assert.ok(delivery, "Disabled route dispatched a reminder");
        return dispatchNotification(db, command, { ...delivery.runtime, clock: () => at });
      },
    }, { now: at, workerId: "reminder-acceptance" });
    assert.equal((await sweepNeoTaskWakes(db, new Date(due.getTime() - 1).toISOString())).queued, 0);
    assert.equal((await sweepNeoTaskWakes(db, now)).queued, 1);
    await tick();
    const rows = await db.query<{ id: string }>("SELECT id FROM neo_task_wake_occurrences");
    assert.equal(rows.length, 1);
    const status = () => reminderDeliveryStatus(db, { participantId: "customer", occurrenceId: rows[0].id });
    assert.equal(attempts.length, 0);
    if (scenario === "restart") assert.equal((await status())?.state, "queued");
    assert.equal((await sweepNeoTaskWakes(db, now)).queued, 0);
    await tick();
    await tick();
    const result = await status();
    t.diagnostic(JSON.stringify({ scenario, now, result, attempts: attempts.length }));
    if (scenario === "route disabled" || scenario === "STOP" || scenario === "window closed") {
      assert.equal(attempts.length, 0);
      assert.equal(result?.state, scenario === "STOP" ? "suppressed" : scenario === "window closed" ? "held" : "queued");
      return;
    }
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].toPhoneNumber, phone);
    const message = attempts[0].interactive;
    assert.ok(message?.type === "button");
    assert.match(message.body, /drink water/i);
    assert.deepEqual(message.buttons.map(b => b.title), ["Done", "Snooze 15 mins", "Reschedule"]);
    assert.equal(result?.state, scenario === "timeout" ? "unknown" : "accepted");
    if (scenario === "timeout") {
      const pending = () => db.query(
        `SELECT c.status, c.reconciliation_status, a.state FROM neo_notification_deliveries d
         JOIN outbox_commands c ON c.id=d.outbox_id
         JOIN neo_notification_attempts a ON a.delivery_id=d.id`);
      const expected = [{ status: "reconciling", reconciliation_status: "pending", state: "unknown" }];
      assert.deepEqual(await pending(), expected);
      await tick(new Date(due.getTime() + 3600_000).toISOString());
      assert.equal(attempts.length, 1);
      assert.equal((await status())?.state, "unknown");
      assert.deepEqual(await pending(), expected);
      return;
    }

    const after = due.getTime() + 1000;
    await chat.reopen(db, after);
    const typed = scenario.startsWith("typed ");
    if (typed) {
      await chat.send("Show my reminders");
      await chat.send("Reminder 1");
    }
    const done = scenario === "restart" || scenario === "typed Done";
    const snooze = scenario === "change time" || scenario === "typed Snooze 15 mins";
    const button = message.buttons[done ? 0 : snooze ? 1 : 2];
    await chat.send(typed ? button.title : button);
    if (!done && !snooze) {
      const [save] = controls(await chat.send("in 10 minutes"));
      await chat.send(typed ? save.title : save);
    }

    // Each delivery's buttons belong to the reminder version that was sent.
    if (!typed) {
      const snapshot = () => db.query("SELECT * FROM neo_reminders");
      const changed = await snapshot();
      for (const old of message.buttons) {
        const reply = await chat.send(old);
        assert.match(reply.body ?? "", /no longer available/i);
        assert.deepEqual(await snapshot(), changed);
      }
    }
    if (done) {
      assert.deepEqual(await db.query("SELECT done_at IS NOT NULL AS done FROM neo_reminders"), [{ done: true }]);
      return;
    }
    const minutes = snooze ? 15 : 10;
    assert.deepEqual(await db.query("SELECT next_due_at FROM neo_task_wake_rules WHERE status='active'"),
      [{ next_due_at: new Date(after + minutes * 60_000) }]);
  });
}

test("a restarted worker sends the confirmed reminder once without another inbound message", async t => {
  const chat = await conversation(t);
  const [confirm] = controls(await chat.send(request));
  await chat.send(confirm);
  const db = await chat.restart();
  const [rule] = await db.query<{ next_due_at: Date }>("SELECT next_due_at FROM neo_task_wake_rules WHERE status='active'");
  const before = chat.sent.length;
  chat.env.NEO_TASK_WAKE_PRODUCTION_ENABLED = true;
  chat.env.PROCESS_ROLE = "worker";
  await chat.reopen(db, rule.next_due_at.getTime() + 1000);
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    const occurrence = await db.queryOne<{ id: string }>("SELECT id FROM neo_task_wake_occurrences");
    if (occurrence && (await reminderDeliveryStatus(db, { participantId: "customer", occurrenceId: occurrence.id }))?.state === "accepted") break;
    await delay(50);
  }
  t.mock.timers.tick(2000);
  const completed = chat.passes();
  while (chat.passes() < completed + 2 && performance.now() < deadline) await delay(50);
  assert.ok(chat.passes() >= completed + 2, "Expected another worker sweep after delivery");
  const rows = await db.query<{ id: string }>("SELECT id FROM neo_task_wake_occurrences");
  assert.equal(rows.length, 1);
  assert.equal((await reminderDeliveryStatus(db, { participantId: "customer", occurrenceId: rows[0].id }))?.state, "accepted");
  assert.equal(chat.sent.length, before + 1);
  assert.match(chat.sent[before].interactive?.body ?? "", /drink water/i);
  assert.equal((await db.query("SELECT id FROM inbox_events")).length, 2);
});
