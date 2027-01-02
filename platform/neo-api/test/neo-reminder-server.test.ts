import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { grantReminderPermission, reminderDeliveryStatus } from "../src/shared/notifications/reminders";
import { publishNotificationIntent } from "../src/shared/notifications/store";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

test("the server sends a due reminder through the reminder composition without switching on other notices", async () => {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  await runMigrations(db);
  const phone = "+2348019700055";
  const env = readEnv({ APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: "true",
    DATABASE_URL: testPostgresDatabaseUrl(), META_WHATSAPP_BUSINESS_ACCOUNT_ID: "12345", META_WHATSAPP_PHONE_NUMBER_ID: "12346" });
  const sent: string[] = [];
  const server = createAppServer({ db, env, reminderDeliveryPermission: { routeId: "commerce-primary" },
    whatsappProvider: { ...mockWhatsAppProvider, async sendMessage(message) {
      if (message.body?.startsWith("Reminder:")) sent.push(message.messageType);
      return { providerMessageId: `wamid.${randomUUID()}` };
    } } });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const raw = JSON.stringify({ eventId: randomUUID(), providerMessageId: "wamid.reminder-inbound", fromPhoneNumber: phone,
      messageType: "text", body: "Hello Neo", occurredAt: new Date().toISOString(),
      channelAddress: { businessAccountId: "12345", phoneNumberId: "12346" } });
    const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/webhooks/whatsapp`, {
      method: "POST", body: raw,
      headers: { "x-neo-whatsapp-signature": "sha256=" + createHmac("sha256", "mock-whatsapp-webhook-secret").update(raw).digest("hex") },
    });
    assert.equal(response.status, 200, await response.text());
    // The worker takes the message in; the service window opens with it.
    let user: { id: string } | undefined;
    for (let check = 0; check < 200 && !user; check++) {
      user = await db.queryOne<{ id: string }>(`SELECT u.id FROM users u JOIN neo_notification_windows w ON w.participant_id = u.id
        WHERE u.phone_number = $1`, [phone]);
      if (!user) await delay(100);
    }
    assert.ok(user);
    assert.equal(await grantReminderPermission(db, user.id, { routeId: "commerce-primary", eventId: randomUUID() }), true);
    const occurrenceId = randomUUID();
    await publishNotificationIntent(db, {
      version: 1, eventType: "reminder", data: { text: "Drink water", version: 1 }, participantId: user.id, routeId: "commerce-primary",
      purpose: "task_updates", priority: "action_required", sensitivity: "private", delivery: { mode: "immediate" }, language: "en",
      cost: { estimatedMinor: null, currency: "NGN" }, deduplicationKey: `reminder:${occurrenceId}`, supersedeKey: `reminder:${randomUUID()}`,
      correlationId: randomUUID(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const read = () => reminderDeliveryStatus(db, { participantId: user.id, occurrenceId });
    for (let check = 0; check < 200 && (await read())?.state === "queued"; check++) await delay(100);
    assert.deepEqual(await read(), { state: "accepted" });
    assert.deepEqual(sent, ["interactive"]);
  } finally {
    server.close();
    await delay(300);
    await db.close();
  }
});
