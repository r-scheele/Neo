import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { createNeoTask, getNeoTask, transitionNeoTask } from "../src/neo-core/tasks";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { openDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { runDurableWorkerOnce } from "../src/shared/durable-queue";
import { canonicalEntryFromVerifiedRoute, resolveCanonicalParticipant } from "../src/shared/identity";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { NotificationIntent } from "../src/shared/notifications/contract";
import { dispatchNotification, recordNotificationQueueFailure, type NotificationRuntime } from "../src/shared/notifications/dispatch";
import { getNotificationPreferences, setNotificationPreferences, setNotificationPurposeConsent } from "../src/shared/notifications/preferences";
import { publishNotificationIntent } from "../src/shared/notifications/store";
import { isNotificationTap, notificationTapHandlers, resolveNotificationTap } from "../src/shared/notifications/taps";
import { proposeNotificationTemplate, saveNotificationTemplateSnapshot } from "../src/shared/notifications/templates";
import { createNotificationWhatsAppAdapter } from "../src/shared/notifications/whatsapp";
import { mockPaymentProvider } from "../src/shared/payments";
import { createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const start = "2026-12-22T11:30:00.000Z";
const minute = 60_000;
const shift = (now: string, ms: number) => new Date(Date.parse(now) + ms).toISOString();
const phone = "+2348019600011";
const otherPhone = "+2348019600012";
const secret = "local-notification-tap-fixture";
const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: {
    displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1", featureProfileId: "test",
    templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test",
  },
});
const meta = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "fake", phoneNumberId: route.addressId });
const choices = ["resume", "stop", "review", "appointments.confirm"].map((choiceKey, index) => ({ index, choiceKey }));
const RESUME = 0, STOP = 1, REVIEW = 2, CONFIRM = 3;
const draft = {
  name: "neo_task_update", language: "en", version: 1, purpose: "task_updates", category: "utility",
  eventTypes: ["task_progress", "task_action_required"],
  variables: [] as never[], quickReplies: choices,
} as const;
const tap = (body: string, from = phone) => ({ messageType: "interactive" as const, body, fromPhoneNumber: from });

async function withDb(action: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const db = openDatabase(testPostgresDatabaseUrl(), { schema: `neo_test_${randomUUID().replaceAll("-", "")}`, dropSchemaOnClose: true });
  try {
    await runMigrations(db);
    await action(await fixture(db));
  } finally {
    await db.close();
  }
}

async function fixture(db: AppDatabase) {
  const context = canonicalEntryFromVerifiedRoute(route, phone)!;
  const actor = { kind: "participant" as const, context };
  const participantId = (await resolveCanonicalParticipant(db, context))!.userId;
  await resolveCanonicalParticipant(db, canonicalEntryFromVerifiedRoute(route, otherPhone)!);
  await setNotificationPurposeConsent(db, participantId, "task_updates", true);
  await setNotificationPreferences(db, participantId, { dailyCap: 20 });
  await proposeNotificationTemplate(db, route, draft);
  await saveNotificationTemplateSnapshot(db, route, [{
    name: draft.name, language: draft.language, version: 1, category: draft.category, status: "approved",
    bodyVariableCount: 0, quickReplyIndices: choices.map(({ index }) => index),
  }], start);

  let now = start;
  let attemptId = "";
  const replies: WhatsAppOutboundMessage[] = [];
  const provider = {
    ...mockWhatsAppProvider,
    sendMessage(message: WhatsAppOutboundMessage) {
      const callback = message.commandContext?.statusCallbackData ?? "";
      if (callback.startsWith("neo-notification:")) attemptId = callback.slice("neo-notification:".length);
      else replies.push(message);
      return { providerMessageId: `wamid.${randomUUID()}` };
    },
  };
  const runtime: NotificationRuntime = {
    enabled: true, environment: "test", routes: new Map([[route.routeId, route]]),
    adapters: new Map([[route.routeId, createNotificationWhatsAppAdapter(provider)]]), clock: () => now,
  };
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
    conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox",
    logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false,
  } as never);

  async function createTask(paused = true) {
    const task = await createNeoTask(db, actor, {
      requestId: randomUUID(), purpose: "Check a fixture", definition: { version: 1, completion: { kind: "verified_fact" } },
    }, now);
    if (paused) await move(task.id, "pause");
    return task.id;
  }
  async function move(taskId: string, operation: "pause" | "resume" | "cancel") {
    const task = await getNeoTask(db, actor, taskId);
    await transitionNeoTask(db, actor, { taskId, expectedVersion: task.version, requestId: randomUUID(), action: { operation } }, now);
  }
  /** Publishes and dispatches one template notification, then returns the payload builder for its buttons. */
  async function notify(taskId: string, patch: Partial<NotificationIntent> = {}) {
    const paused = (await getNeoTask(db, actor, taskId)).state === "paused";
    attemptId = "";
    await publishNotificationIntent(db, {
      version: 1, participantId, routeId: route.routeId, taskId, purpose: "task_updates", priority: "normal",
      ...(paused
        ? { eventType: "task_action_required", data: { action: "review" }, aboutPause: true }
        : { eventType: "task_progress", data: { phase: "completed", count: 1 } }),
      delivery: { mode: "immediate" }, expiresAt: shift(start, 45 * 24 * 60 * minute), deduplicationKey: randomUUID(),
      correlationId: randomUUID(), sensitivity: "public", language: "en", cost: { estimatedMinor: 0, currency: "NGN" }, ...patch,
    } as NotificationIntent, now);
    await runDurableWorkerOnce(db, {
      inbox: () => ({}), notificationsEnabled: true,
      outbox: (command) => dispatchNotification(db, command, runtime),
      afterOutboxFailure: (command) => recordNotificationQueueFailure(db, command, now),
    }, { workerId: "taps-fixture", now, clock: () => now });
    assert.ok(attemptId, "notification did not reach the provider");
    const sent = attemptId;
    return (index: number) => `neo-notification:${sent}:${index}`;
  }
  const taskState = async (taskId: string) => {
    const { state, version } = await getNeoTask(db, actor, taskId);
    return { state, version };
  };
  /** A signed Meta webhook. Template quick replies arrive as "button" messages. */
  async function receive(messages: Array<{ id: string; payload?: string; text?: string; label?: string }>) {
    const raw = JSON.stringify({
      object: "whatsapp_business_account", entry: [{ id: route.accountId, changes: [{ field: "messages", value: {
        metadata: { phone_number_id: route.addressId }, messages: messages.map(({ id, payload, text, label }) => ({
          from: phone.slice(1), id, timestamp: String(Date.parse(now) / 1000),
          ...(payload ? { type: "button", button: { payload, text: label ?? "Resume" } } : { type: "text", text: { body: text } }),
        })),
      } }] }],
    });
    await receiveWhatsAppCallback(db, {
      provider: meta, rawBody: raw, signature: "sha256=" + createHmac("sha256", secret).update(raw).digest("hex"),
      channelRoutes: createChannelRouteDirectory(route), environment: "test", now, receiveApplicationStatuses: async () => false,
    });
  }
  const work = () => runDurableWorkerOnce(db, { inbox: handlers.inbox, outbox: async () => {} }, { workerId: "taps-inbox", now, clock: () => now });

  return {
    db, participantId, replies, createTask, move, notify, taskState, receive, work,
    resolve: (body: string, from?: string) => resolveNotificationTap(db, route, tap(body, from), now),
    setNow(value: string) { now = value; },
  };
}

test("only an interactive control with the exact payload shape is a tap", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  assert.ok(isNotificationTap(tap(`neo-notification:${id}:3`)));
  for (const body of ["neo-notification:not-a-uuid:0", `neo-notification:${id}:11`, `neo-notification:${id}`, "resume"]) {
    assert.equal(isNotificationTap(tap(body)), false, body);
  }
  assert.equal(isNotificationTap({ messageType: "text", body: `neo-notification:${id}:0` }), false);
});

test("a signed template button resumes its own task through the worker and replies once", () => withDb(async (f) => {
  const other = await f.createTask();
  const task = await f.createTask();
  const button = await f.notify(task);
  const message = { id: "wamid.tap-resume", payload: button(RESUME) };
  await f.receive([message]);
  await f.work();
  await f.receive([message]); // Meta redelivery of the same message.
  await f.work();

  assert.equal((await f.taskState(task)).state, "created");
  assert.equal((await f.taskState(other)).state, "paused");
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].toPhoneNumber, phone);
  assert.match(f.replies[0].body ?? "", /active again/);
}));

test("a STOP delivered in the same batch as a tap is honoured", () => withDb(async (f) => {
  const task = await f.createTask();
  const button = await f.notify(task);
  await f.receive([{ id: "wamid.batch-tap", payload: button(RESUME) }, { id: "wamid.batch-stop", text: "STOP" }]);
  // Applied on receipt, before any worker has run.
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, true);
  await f.work();
  assert.equal((await f.taskState(task)).state, "created");
}));

test("a stop button opts out even when its label is not a STOP phrase, and never resumes", () => withDb(async (f) => {
  const task = await f.createTask();
  const button = await f.notify(task);
  await f.receive([{ id: "wamid.stop-button", payload: button(STOP), label: "No more of these" }]);
  await f.work();
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, true);
  assert.equal((await f.taskState(task)).state, "paused");
  assert.match(f.replies[0].body ?? "", /notifications are off/);
}));

test("a replayed tap after a later pause writes nothing", () => withDb(async (f) => {
  const task = await f.createTask();
  const button = await f.notify(task);
  assert.equal((await f.resolve(button(RESUME)))?.status, "resumed");
  assert.equal((await f.resolve(button(RESUME)))?.status, "opened");
  await f.move(task, "pause");
  const before = await f.taskState(task);
  const replay = await f.resolve(button(RESUME));
  assert.equal(replay?.status === "recovered" && replay.reason, "replayed");
  assert.deepEqual(await f.taskState(task), before);
}));

test("review and unowned choices never change the task", () => withDb(async (f) => {
  const task = await f.createTask();
  const button = await f.notify(task);
  const before = await f.taskState(task);
  assert.equal((await f.resolve(button(REVIEW)))?.status, "opened");
  const confirm = await f.resolve(button(CONFIRM));
  assert.equal(confirm?.status === "recovered" && confirm.reason, "open_app");
  assert.deepEqual(await f.taskState(task), before);
}));

test("forged, foreign and unknown-button taps get the same recovery and write nothing", () => withDb(async (f) => {
  const task = await f.createTask();
  const button = await f.notify(task);
  const before = await f.taskState(task);
  const results = [
    await f.resolve(`neo-notification:${randomUUID()}:0`),
    await f.resolve(button(9)),
    await f.resolve(button(RESUME), otherPhone),
    await f.resolve(button(STOP), otherPhone),
  ];
  for (const result of results) assert.equal(result?.status === "recovered" && result.reason, "unmatched");
  assert.equal((await getNotificationPreferences(f.db, f.participantId)).optedOut, false);
  assert.deepEqual(await f.taskState(task), before);
}));

test("expired, superseded and cancelled taps explain why and write nothing", () => withDb(async (f) => {
  const reason = async (body: string) => {
    const result = await f.resolve(body);
    return result?.status === "recovered" ? result.reason : result?.status;
  };
  const stale = await f.createTask();
  const older = await f.notify(stale, { supersedeKey: "progress" });
  await f.notify(stale, { supersedeKey: "progress" });
  const cancelled = await f.createTask(false);
  const cancelledButton = await f.notify(cancelled);
  await f.move(cancelled, "cancel");
  const short = await f.createTask();
  const shortButton = await f.notify(short, { expiresAt: shift(start, minute) });
  f.setNow(shift(start, 2 * minute));

  const before = [await f.taskState(stale), await f.taskState(cancelled), await f.taskState(short)];
  assert.equal(await reason(older(RESUME)), "superseded");
  assert.equal(await reason(cancelledButton(RESUME)), "cancelled");
  assert.equal(await reason(shortButton(RESUME)), "expired");
  assert.deepEqual([await f.taskState(stale), await f.taskState(cancelled), await f.taskState(short)], before);
}));

test("a typed reply is left to the conversation", () => withDb(async (f) => {
  assert.equal(await resolveNotificationTap(f.db, route, { messageType: "text", body: "resume", fromPhoneNumber: phone }, start), undefined);
}));

test("a handler registered for a notification kind replies instead of resuming", () => withDb(async (f) => {
  const task = await f.createTask();
  const button = await f.notify(task);
  const before = await f.taskState(task);
  notificationTapHandlers.task_updates = async (_db, seen) =>
    seen.participantId === f.participantId && seen.payload === button(RESUME) ? "Found: 2." : undefined;
  try {
    assert.deepEqual(await f.resolve(button(RESUME)), { status: "handled", reply: "Found: 2." });
    assert.deepEqual(await f.taskState(task), before);
  } finally {
    delete notificationTapHandlers.task_updates;
  }
}));
