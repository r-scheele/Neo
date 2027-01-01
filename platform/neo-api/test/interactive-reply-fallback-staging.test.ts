// On open staging, uncertified, the text copy of a rejected reply goes only where the reply itself could go.
import assert from "node:assert/strict";
import test from "node:test";

import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { commerceWhatsAppAccessPolicy } from "../src/shared/closed-beta";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { enqueueOutboxCommand, receiveInboxEvent, replayOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce } from "../src/shared/durable-queue";
import type { RuntimeEnv } from "../src/shared/env";
import { mockPaymentProvider } from "../src/shared/payments";
import { createCertifiedWhatsAppProvider, providerCertificationGate } from "../src/shared/provider-certification";
import { createRuntimeWorkerHandlers, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppInteractiveMessage, WhatsAppOutboundMessage, WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

const env: RuntimeEnv = { APP_ENV: "staging", APP_URL: "https://staging.invalid", RUN_LIVE_INTEGRATION_TESTS: false,
  MOCK_WHATSAPP_PROVIDER: false, MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true,
  MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true, STAGING_OPEN_ACCESS_ENABLED: true, WHATSAPP_DELIVERY_MODE: "outbox" };
const phone = "+2348000000047";
const channelAddress = { businessAccountId: "waba", phoneNumberId: "number", routeId: "commerce-primary" };
const conversation = `${channelAddress.routeId}:${phone}`;
const buttons: WhatsAppInteractiveMessage = { type: "button", body: "Pick.", buttons: [{ id: "Cancel", title: "Cancel" }] };
const gate = providerCertificationGate(env, { capability: "whatsapp", provider: "meta", environment: "staging-test",
  adapterVersion: "test", credentialVersion: "v1", callbackUrl: "https://staging.invalid/webhooks/whatsapp" });

async function withDb(run: (db: AppDatabase) => Promise<void>) {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await run(db);
  } finally {
    await db.close();
  }
}

/** A customer message and the reply queued for it. */
async function asked(db: AppDatabase, { hoursAgo = 0, suffix = "", message = {} as Partial<WhatsAppOutboundMessage>,
  failureFallback = undefined as WhatsAppOutboundMessage | undefined, orderingSequence = 0 } = {}) {
  const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: `in${suffix}-${hoursAgo}`,
    conversationKey: conversation, occurredAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), payload: {},
    completed: { outcome: "handled", result: {} } });
  const reply: WhatsAppOutboundMessage = { toPhoneNumber: phone, channelAddress, messageType: "interactive", body: "Pick.",
    interactive: buttons, ...message };
  return (await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, { commandType: "whatsapp_send", aggregateType: "conversation",
    aggregateId: conversation, payload: { sourceEventId: event.id, message: reply, ...(failureFallback ? { failureFallback } : {}) },
    idempotencyKey: `${event.id}:whatsapp_response:0${suffix}`, orderingSequence, provider: "meta" })).command;
}

/** Drains the queue through the certified Meta adapter, which rejects every interactive type not in `accepts`. */
async function deliver(db: AppDatabase, textAnswer: "accept" | "timeout" = "accept", accepts: string[] = []) {
  const original = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    const { type, interactive } = JSON.parse(await new Response(init?.body).text());
    requests.push(interactive?.type ?? type);
    if (type === "interactive" && !accepts.includes(interactive.type)) return Response.json({ error: { message: "Rejected", code: 131009 } }, { status: 400 });
    if (textAnswer === "timeout") throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    return Response.json({ messages: [{ id: `wamid.${requests.length}` }] });
  }) as typeof fetch;
  try {
    const provider = createCertifiedWhatsAppProvider(db,
      createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "number" }), gate, commerceWhatsAppAccessPolicy(env));
    const handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: provider, paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true });
    for (let pass = 0; pass < 5; pass += 1) await runDurableWorkerOnce(db, handlers);
    return requests;
  } finally {
    globalThis.fetch = original;
  }
}
const statuses = async (db: AppDatabase) => (await db.query<{ status: string }>(
  "SELECT status FROM outbox_commands ORDER BY length(idempotency_key)")).map((row) => row.status);

test("the text copy is sent on open staging without certification", () => withDb(async (db) => {
  assert.equal(gate.required, true);
  await asked(db);
  assert.deepEqual(await deliver(db), ["button", "text"]);
  assert.deepEqual(await statuses(db), ["dead_letter", "completed"]);
}));

test("a rejected Flow, then its rejected list, still reaches the customer as text", () => withDb(async (db) => {
  const flow: WhatsAppInteractiveMessage = { type: "flow", body: "Pick.", buttonText: "Open", flowId: "f", flowToken: "t", screen: "S" };
  const list: WhatsAppInteractiveMessage = { type: "list", body: "Pick.", buttonText: "View", sections: [{ rows: [{ id: "Deals", title: "Deals" }] }] };
  await asked(db, { message: { interactive: flow },
    failureFallback: { toPhoneNumber: phone, channelAddress, messageType: "interactive", body: "Pick.", interactive: list } });
  assert.deepEqual(await deliver(db), ["flow", "list", "text"]);
  assert.deepEqual(await statuses(db), ["dead_letter", "dead_letter", "completed"]);
}));

test("a text copy with an unknown outcome waits for reconciliation", () => withDb(async (db) => {
  await asked(db);
  assert.deepEqual(await deliver(db, "timeout"), ["button", "text"]);
  assert.deepEqual(await statuses(db), ["dead_letter", "reconciling"]);
  assert.deepEqual(await deliver(db), []);
}));

const actor = { actorType: "admin" as const, actorId: "fixture" };
const commands = async (db: AppDatabase) => await db.query<{ id: string; status: string }>(
  "SELECT id, status FROM outbox_commands ORDER BY length(idempotency_key)");
const flow: WhatsAppInteractiveMessage = { type: "flow", body: "Pick.", buttonText: "Open", flowId: "f", flowToken: "t", screen: "S" };
const list: WhatsAppInteractiveMessage = { type: "list", body: "Pick.", buttonText: "View", sections: [{ rows: [{ id: "Deals", title: "Deals" }] }] };
const withListFallback = { message: { interactive: flow }, failureFallback: {
  toPhoneNumber: phone, channelAddress, messageType: "interactive" as const, body: "Pick.", interactive: list } };

for (const [name, accepts, sent] of [["its list fallback", ["list"], ["flow", "list"]],
  ["the text copy of that list", [], ["flow", "list", "text"]]] as const) {
  test(`replaying a dead-lettered reply sends nothing after ${name} was sent`, () => withDb(async (db) => {
    await asked(db, withListFallback);
    assert.deepEqual(await deliver(db, "accept", [...accepts]), sent);
    for (const { id, status } of await commands(db)) {
      if (status !== "dead_letter") continue;
      await replayOutboxCommand(db, id, actor);
    }
    assert.deepEqual(await deliver(db, "accept", ["flow", "list"]), []);
    assert.deepEqual((await statuses(db)).filter((status) => status !== "completed"), []);
  }));
}

for (const [name, options, accepts, sent] of [
  ["a Flow's list fallback", withListFallback, ["list"], ["flow", "list"]],
  ["a text copy", {}, [], ["button", "text"]],
  ["the text copy of a Flow's list", withListFallback, [], ["flow", "list", "text"]],
] as const) {
  test(`${name} with an unknown outcome is never sent again`, () => withDb(async (db) => {
    await asked(db, options);
    assert.deepEqual(await deliver(db, "timeout", [...accepts]), sent);
    const all = await commands(db);
    const unknown = all.at(-1)!;
    assert.equal(unknown.status, "reconciling");
    await assert.rejects(replayOutboxCommand(db, unknown.id, actor), /verified provider evidence/);
    // An operator's note, a typed reference or a claim of evidence is not proof that nothing arrived.
    for (const claim of [{}, { providerReference: "wamid.typed" },
      { providerReference: "wamid.typed", evidence: { verified: true as const, contractVersion: "neo-provider-command-v1", providerReference: "wamid.typed" } }]) {
      await assert.rejects(resolveOutboxReconciliation(db, unknown.id, { outcome: "failed", actor, note: "Looks unsent", ...claim }),
        /may have arrived/);
    }
    for (const { id, status } of all) if (status === "dead_letter") await replayOutboxCommand(db, id, actor);
    assert.deepEqual(await deliver(db, "accept", ["flow", "list", "button"]), []);
    assert.equal((await commands(db)).at(-1)!.status, "reconciling");
  }));
}

test("a reply whose copy has an unknown outcome does not hold back later replies", () => withDb(async (db) => {
  await asked(db);
  await deliver(db, "timeout");
  await asked(db, { hoursAgo: 1, orderingSequence: 5 });
  assert.deepEqual(await deliver(db, "accept", ["button"]), ["button"]);
}));

test("a first reply with an unknown outcome still holds back later ones", () => withDb(async (db) => {
  const first = await asked(db);
  await db.execute("UPDATE outbox_commands SET status = 'reconciling' WHERE id = $1", [first.id]);
  await asked(db, { hoursAgo: 1, orderingSequence: 5 });
  assert.deepEqual(await deliver(db, "accept", ["button"]), []);
  assert.equal((await resolveOutboxReconciliation(db, first.id, { outcome: "failed", actor, note: "Provider shows no message" })).status, "dead_letter");
}));

test("other commands with an unknown outcome can still be replayed", () => withDb(async (db) => {
  const reply = await asked(db);
  await db.execute("UPDATE outbox_commands SET status = 'reconciling' WHERE id = $1", [reply.id]);
  assert.equal((await replayOutboxCommand(db, reply.id, actor)).status, "pending");
}));

test("ownership and the 24-hour limit still apply to a text copy", () => withDb(async (db) => {
  const raw: WhatsAppProvider = { ...createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "number" }),
    prepareMessageSend: undefined, sendMessage: () => ({ providerMessageId: "wamid.sent" }) };
  const provider = createCertifiedWhatsAppProvider(db, raw, gate, commerceWhatsAppAccessPolicy(env));
  const attempt = async (command: { id: string; idempotencyKey: string }, changes: Partial<WhatsAppOutboundMessage> = {}) =>
    await provider.sendMessage({ toPhoneNumber: phone, channelAddress, messageType: "text", body: "Pick.", ...changes,
      commandContext: { commandId: command.id, idempotencyKey: command.idempotencyKey, attempt: 1, timeoutMs: 1000, traceId: "t" } });
  const claim = (id: string) => db.execute("UPDATE outbox_commands SET status = 'processing' WHERE id = $1", [id]);

  const current = await asked(db, { suffix: ":text_fallback" });
  await assert.rejects(attempt(current), /certification/, "not being sent by the queue");
  await claim(current.id);
  assert.equal((await attempt(current)).providerMessageId, "wamid.sent");
  await assert.rejects(attempt(current, { toPhoneNumber: "+2348000000048" }), /certification/, "another recipient");
  await assert.rejects(attempt(current, { messageType: "template" }), /certification/, "a template");
  for (const [options, why] of [[{ suffix: ":text_fallback", hoursAgo: 25 }, "expired"],
    [{ suffix: ":other_fallback" }, "another suffix"], [{ suffix: ":text_fallback:text_fallback" }, "a repeated suffix"],
    [{ suffix: ":text_fallback:flow_failure_fallback" }, "reversed suffixes"]] as const) {
    const command = await asked(db, options);
    await claim(command.id);
    await assert.rejects(attempt(command), /certification/, why);
  }
}));
