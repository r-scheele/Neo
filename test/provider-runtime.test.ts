import assert from "node:assert/strict";
import test from "node:test";

import { ProviderResponseError, TransientProviderError, claimNextInboxEvent, enqueueOutboxCommand, getInboxEvent, getOutboxCommand, replayOutboxCommand, runDurableWorkerOnce } from "../src/durable-queue";
import { openDatabase, openTestDatabase, runMigrations } from "../src/db";
import { createOutboxWhatsAppProvider, createRuntimeWorkerHandlers, receiveWhatsAppCallback, WebhookReceiptError, type WhatsAppSendCommandPayload } from "../src/provider-runtime";
import { mockLogisticsProvider } from "../src/shipments";
import { mockPaymentProvider } from "../src/payments";
import type { NinVerificationProvider } from "../src/nin-verification";
import {
  createMockWhatsAppSignature,
  createMetaWhatsAppProvider,
  mockConversationPlanner,
  mockWhatsAppProvider,
  sendWhatsAppMessage,
  type WhatsAppOutboundMessage,
  type WhatsAppProvider,
} from "../src/whatsapp";

test("verified WhatsApp receipt survives a worker crash and outbox delivery remains duplicate-safe", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let sends = 0;
  let deliveredContext: WhatsAppOutboundMessage["commandContext"];
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage(message) {
      sends += 1;
      deliveredContext = message.commandContext;
      return { providerMessageId: `provider-${sends}`, rawPayload: { accepted: true } };
    },
  };
  const rawBody = JSON.stringify({
    eventId: "durable-wa-1",
    providerMessageId: "wamid-durable-1",
    fromPhoneNumber: "+2348000000001",
    messageType: "text",
    body: "hello",
  });

  try {
    const receipt = await receiveWhatsAppCallback(db, { provider, rawBody, signature: createMockWhatsAppSignature(rawBody), now: "2026-07-14T10:00:00.000Z" });
    assert.equal(receipt.event.status, "pending");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count, 0);
    assert.equal((await receiveWhatsAppCallback(db, { provider, rawBody, signature: createMockWhatsAppSignature(rawBody) })).duplicate, true);

    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider,
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
    });
    const claimed = await claimNextInboxEvent(db, "crashing-worker", { now: "2026-07-14T10:00:00.000Z", leaseMs: 1 });
    assert.equal(claimed?.id, receipt.event.id);
    await handlers.inbox(claimed!);
    assert.equal((await getInboxEvent(db, receipt.event.id)).status, "processing");
    const queued = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE command_type = 'whatsapp_send'");
    assert.ok(queued);
    assert.equal((await getOutboxCommand(db, queued.id)).status, "pending");
    assert.equal(sends, 0);

    await runDurableWorkerOnce(db, handlers, {
      workerId: "restarted-worker",
      now: "2099-07-14T10:00:00.002Z",
      afterHandler(kind) { if (kind === "outbox") throw new Error("crash after provider success and local persistence"); },
    });
    assert.equal((await getInboxEvent(db, receipt.event.id)).status, "completed");
    assert.equal((await getOutboxCommand(db, queued.id)).status, "dead_letter");
    assert.equal(sends, 1);
    assert.equal(deliveredContext?.idempotencyKey, `${receipt.event.id}:whatsapp_response:0`);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events WHERE direction = 'outbound'"))?.count, 1);
    await replayOutboxCommand(db, queued.id, { actorType: "admin", actorId: "ops-1" }, "2099-07-14T10:00:00.003Z");
    await runDurableWorkerOnce(db, handlers, { workerId: "reconciliation-worker", now: "2099-07-14T10:00:00.003Z" });
    assert.equal((await getOutboxCommand(db, queued.id)).status, "completed");
    assert.equal(sends, 1);
  } finally {
    await db.close();
  }
});

test("invalid and malformed signed WhatsApp callbacks fail before durable receipt", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    await assert.rejects(
      receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody: "{}", signature: "invalid" }),
      (error) => error instanceof WebhookReceiptError && error.status === 401,
    );
    const malformed = "{}";
    await assert.rejects(
      receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody: malformed, signature: createMockWhatsAppSignature(malformed) }),
      (error) => error instanceof WebhookReceiptError && error.status === 400 && error.message === "Malformed signed WhatsApp event.",
    );
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inbox_events"))?.count, 0);
  } finally {
    await db.close();
  }
});

test("closed beta durably ignores inbound messages from phones outside the invite list", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const rawBody = JSON.stringify({ eventId: "closed-beta-outsider", providerMessageId: "wamid-outsider", fromPhoneNumber: "+2348000000099", messageType: "text", body: "hello" });
  try {
    const receipt = await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
    const result = await runDurableWorkerOnce(db, createRuntimeWorkerHandlers(db, {
      whatsappProvider: mockWhatsAppProvider,
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
      closedBeta: { enabled: true, phoneNumbers: new Set(["+2348000000001"]), sandboxLogisticsEnabled: true, sandboxPayoutsEnabled: true },
    }));
    assert.equal(result.inbox?.outcome, "closed_beta_not_invited");
    assert.equal((await getInboxEvent(db, receipt.event.id)).status, "completed");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 0);
  } finally {
    await db.close();
  }
});

test("closed beta rejects an outsider identity event before any NIN provider call", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let providerCalls = 0;
  const ninProvider: NinVerificationProvider = {
    name: "dojah",
    async verifyNin() {
      providerCalls += 1;
      throw new Error("NIN provider must not be called for an unauthorized beta phone.");
    },
  };
  const rawBody = JSON.stringify({
    eventId: "closed-beta-outsider-identity",
    providerMessageId: "wamid-outsider-identity",
    fromPhoneNumber: "+2348000000099",
    messageType: "flow",
    body: "flow completed",
    identityVerificationRequestId: "untrusted-request-id",
  });
  try {
    const receipt = await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
    const result = await runDurableWorkerOnce(db, createRuntimeWorkerHandlers(db, {
      whatsappProvider: mockWhatsAppProvider,
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
      ninVerificationProvider: ninProvider,
      identityHashSecret: "test-identity-secret",
      closedBeta: { enabled: true, phoneNumbers: new Set(["+2348000000001"]), sandboxLogisticsEnabled: true, sandboxPayoutsEnabled: true },
    }));
    assert.equal(result.inbox?.outcome, "closed_beta_not_invited");
    assert.equal(providerCalls, 0);
    assert.equal((await getInboxEvent(db, receipt.event.id)).status, "completed");
  } finally {
    await db.close();
  }
});

test("closed beta share link durably enrolls a new tester and redacts the invite token", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const token = "invite_token_12345678901234567890";
  const phone = "+2348000000098";
  const beta = {
    enabled: true,
    phoneNumbers: new Set<string>(),
    inviteToken: token,
    whatsappPhoneNumber: "+2347041074812",
    sandboxLogisticsEnabled: true,
    sandboxPayoutsEnabled: true,
  };
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: mockWhatsAppProvider,
    paymentProvider: mockPaymentProvider,
    logisticsProvider: mockLogisticsProvider,
    conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "outbox",
    paymentDeliveryMode: "outbox",
    logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: true,
    closedBeta: beta,
  });
  const rawBody = JSON.stringify({ eventId: "closed-beta-link", providerMessageId: "wamid-link", fromPhoneNumber: phone, messageType: "text", body: `Hi Neo. Beta access: ${token}` });
  try {
    const receipt = await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, signature: createMockWhatsAppSignature(rawBody), closedBeta: beta });
    assert.doesNotMatch(JSON.stringify((await getInboxEvent(db, receipt.event.id)).payload), new RegExp(token));
    const first = await runDurableWorkerOnce(db, handlers);
    assert.equal(first.inbox?.outcome, "closed_beta_enrolled");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM closed_beta_enrollments WHERE phone_number = $1 AND status = 'active'", [phone]))?.count, 1);
    assert.equal((await db.queryOne<{ body: string }>("SELECT body FROM message_events WHERE direction = 'inbound' AND provider_message_id = $1", ["wamid-link"]))?.body, "Hi Neo");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'closed_beta.enrolled'"))?.count, 1);

    const followupBody = JSON.stringify({ eventId: "closed-beta-followup", providerMessageId: "wamid-followup", fromPhoneNumber: phone, messageType: "text", body: "I want to buy" });
    await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody: followupBody, signature: createMockWhatsAppSignature(followupBody), closedBeta: beta });
    const followup = await runDurableWorkerOnce(db, handlers);
    assert.equal(followup.inbox?.outcome, "processed");
  } finally {
    await db.close();
  }
});

test("an ambiguous WhatsApp timeout enters reconciliation instead of blind retry", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage() { throw new Error("Meta request timed out after the socket closed"); },
  };
  try {
    const command = (await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: "chat-timeout",
      payload: { message: { toPhoneNumber: "+2348000000001", messageType: "text", body: "Hello" } },
      idempotencyKey: "inbound-timeout:whatsapp_response:0",
      orderingSequence: 0,
      provider: provider.name,
    })).command;
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider,
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
    });

    await runDurableWorkerOnce(db, handlers);

    assert.equal((await getOutboxCommand(db, command.id)).status, "reconciling");
    assert.equal((await getOutboxCommand(db, command.id)).reconciliationStatus, "pending");
  } finally {
    await db.close();
  }
});

test("a rejected Meta Flow preserves error details and automatically delivers its list fallback", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const originalFetch = globalThis.fetch;
  const requests: Array<Record<string, any>> = [];
  const providerError = {
    error: {
      message: "(#131009) Parameter value is not valid",
      code: 131009,
      error_data: { details: "flow_action_payload.screen is not valid for this Flow" },
      fbtrace_id: "trace-flow-rejection",
    },
  };
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)) as Record<string, any>);
    if (requests.length === 1) {
      return new Response(JSON.stringify(providerError), { status: 400, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ messages: [{ id: "wamid.flow-fallback-list" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const provider = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "phone" });

  try {
    const seeded = await sendWhatsAppMessage(db, {
      provider: mockWhatsAppProvider,
      toPhoneNumber: "+2348000000045",
      messageType: "text",
      body: "Queued Flow placeholder",
    });
    const flow = (await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: "+2348000000045",
      payload: {
        sourceEventId: "fashion-source-event",
        message: {
          toPhoneNumber: "+2348000000045",
          messageType: "interactive",
          body: "I found Fashion options.",
          interactive: {
            type: "flow", body: "I found Fashion options.", buttonText: "View options", flowId: "published-flow",
            flowToken: "signed-flow-token", screen: "FILTERS", flowAction: "data_exchange",
          },
        },
        failureFallback: {
          toPhoneNumber: "+2348000000045",
          messageType: "interactive",
          body: "I found 3 in-stock Fashion options. Tap below to compare and choose.",
          interactive: {
            type: "list",
            body: "I found 3 in-stock Fashion options. Tap below to compare and choose.",
            buttonText: "View options",
            sections: [{ title: "Top picks", rows: [
              { id: "1", title: "1. Ankara dress" },
              { id: "2", title: "2. Leather loafers" },
              { id: "3", title: "3. Linen shirt" },
            ] }],
          },
        },
      },
      idempotencyKey: "fashion-source-event:whatsapp_response:0",
      orderingSequence: 0,
      provider: provider.name,
    })).command;
    await db.execute(
      "UPDATE message_events SET provider = $1, provider_message_id = $2 WHERE id = $3",
      [provider.name, `outbox:${flow.id}`, seeded.message.id],
    );
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider,
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
    });

    await runDurableWorkerOnce(db, handlers);
    const failed = await getOutboxCommand(db, flow.id);
    assert.equal(failed.status, "dead_letter");
    assert.equal(failed.errorType, ProviderResponseError.name);
    assert.match(failed.errorMessage ?? "", /flow_action_payload\.screen is not valid for this Flow/);
    assert.deepEqual(failed.response, providerError);
    const fallbackRow = await db.queryOne<{ id: string }>(
      "SELECT id FROM outbox_commands WHERE idempotency_key = $1",
      [`${flow.idempotencyKey}:flow_failure_fallback`],
    );
    assert.ok(fallbackRow);
    const pendingFallback = await getOutboxCommand<WhatsAppSendCommandPayload>(db, fallbackRow.id);
    assert.equal(pendingFallback.status, "pending");
    assert.equal(pendingFallback.payload.chatSessionId, seeded.session.id);

    await runDurableWorkerOnce(db, handlers);
    const fallback = await getOutboxCommand<WhatsAppSendCommandPayload>(db, fallbackRow.id);
    assert.equal(fallback.status, "completed");
    assert.equal(fallback.providerReference, "wamid.flow-fallback-list");
    assert.equal((await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM message_events WHERE chat_session_id = $1 AND provider_message_id = $2",
      [seeded.session.id, "wamid.flow-fallback-list"],
    ))?.count, 1);
    assert.equal(requests[0]?.interactive?.type, "flow");
    assert.equal(requests[1]?.interactive?.type, "list");
    assert.deepEqual(requests[1]?.interactive?.action?.sections?.[0]?.rows?.map((row: { id: string }) => row.id), ["1", "2", "3"]);
  } finally {
    globalThis.fetch = originalFetch;
    await db.close();
  }
});

test("a late WhatsApp event is interpreted read-only and requests fresh confirmation", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: mockWhatsAppProvider,
    paymentProvider: mockPaymentProvider,
    logisticsProvider: mockLogisticsProvider,
    conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "direct",
    paymentDeliveryMode: "outbox",
    logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: true,
  });
  const phone = "+2348000000042";
  const callback = (eventId: string, occurredAt: string, providerSequence: string, now: string) => {
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber: phone, messageType: "text", body: "yes", occurredAt, providerSequence });
    return receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, signature: createMockWhatsAppSignature(rawBody), now });
  };
  try {
    await callback("newer", "2026-07-14T10:00:02.000Z", "102", "2026-07-14T10:00:02.000Z");
    await runDurableWorkerOnce(db, handlers, { now: "2026-07-14T10:00:02.000Z" });
    await callback("older", "2026-07-14T10:00:01.000Z", "101", "2026-07-14T10:00:03.000Z");
    const result = await runDurableWorkerOnce(db, handlers, { now: "2026-07-14T10:00:03.000Z" });
    assert.equal(result.inbox?.outcome, "late_read_only");
    assert.equal(result.inbox?.writeEligible, false);
    const outbound = await db.queryOne<{ body: string }>("SELECT body FROM message_events WHERE direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1");
    assert.ok(outbound);
    assert.match(outbound.body, /arrived after a newer one/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  } finally {
    await db.close();
  }
});

test("a delayed WhatsApp reply is superseded after a newer buyer turn", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const attemptedBodies: string[] = [];
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage(message) {
      attemptedBodies.push(message.body ?? message.interactive?.body ?? "");
      if (attemptedBodies.length === 1) throw new TransientProviderError("temporary Meta outage");
      return { providerMessageId: `provider-supersession-${attemptedBodies.length}`, rawPayload: { accepted: true } };
    },
  };
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: provider,
    paymentProvider: mockPaymentProvider,
    logisticsProvider: mockLogisticsProvider,
    conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "outbox",
    paymentDeliveryMode: "outbox",
    logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: true,
  });
  const phone = "+2348000000043";
  const callback = async (eventId: string, body: string, occurredAt: string, providerSequence: string, fromPhoneNumber = phone) => {
    const rawBody = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber, messageType: "text", body, occurredAt, providerSequence });
    await receiveWhatsAppCallback(db, { provider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
  };
  try {
    await callback("reply-source-old", "Hello Neo", "2026-07-16T10:00:00.000Z", "100");
    await runDurableWorkerOnce(db, handlers);
    const firstCommand = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands ORDER BY ordering_sequence LIMIT 1");
    assert.ok(firstCommand);
    assert.equal((await getOutboxCommand(db, firstCommand.id)).status, "retry");

    await callback("reply-source-new", "Good morning Neo", "2026-07-16T10:00:01.000Z", "101");
    await db.execute("UPDATE outbox_commands SET next_attempt_at = $1 WHERE id = $2", ["2000-01-01T00:00:00.000Z", firstCommand.id]);
    await runDurableWorkerOnce(db, handlers);
    const superseded = await getOutboxCommand(db, firstCommand.id);
    assert.equal(superseded.status, "completed");
    assert.equal(superseded.providerReference, `superseded:${firstCommand.id}`);
    assert.equal(attemptedBodies.length, 1);
    assert.equal(attemptedBodies[0], "Hi, I’m Neo. Tell me what you want to buy, or choose an option below.");

    const secondCommand = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE id <> $1", [firstCommand.id]);
    assert.ok(secondCommand);
    assert.equal((await getOutboxCommand(db, secondCommand.id)).status, "pending");
    await callback("other-phone-source", "Hello Neo", "2026-07-16T10:00:02.000Z", "102", "+2348000000044");
    const latestDelivery = await runDurableWorkerOnce(db, handlers);
    assert.equal(latestDelivery.outbox?.id, secondCommand.id);
    assert.equal(attemptedBodies.length, 2);
    assert.equal(attemptedBodies[1], "Hi, I’m Neo. Tell me what you want to buy, or choose an option below.");
    await runDurableWorkerOnce(db, handlers);
    assert.equal(attemptedBodies.length, 3);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE status = 'completed'"))?.count, 3);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count, 2);
  } finally {
    await db.close();
  }
});

test("a cross-conversation seller notification is not superseded by seller recency", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const attemptedBodies: string[] = [];
  const provider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage(message) {
      attemptedBodies.push(message.body ?? message.interactive?.body ?? "");
      return { providerMessageId: `provider-cross-conversation-${attemptedBodies.length}`, rawPayload: { accepted: true } };
    },
  };
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: provider,
    paymentProvider: mockPaymentProvider,
    logisticsProvider: mockLogisticsProvider,
    conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "outbox",
    paymentDeliveryMode: "outbox",
    logisticsDeliveryMode: "outbox",
    automatedCommerceWritesEnabled: true,
  });
  const buyerPhone = "+2348000000045";
  const sellerPhone = "+2348000000046";
  try {
    const sellerSession = await sendWhatsAppMessage(db, {
      toPhoneNumber: sellerPhone,
      messageType: "text",
      body: "Existing seller reply",
      provider,
    });
    await db.execute(
      "UPDATE chat_sessions SET latest_processed_event_id = $1 WHERE id = $2",
      ["seller-latest-source", sellerSession.session.id],
    );
    const queuedProvider = createOutboxWhatsAppProvider(db, provider, {
      sourceEventId: "buyer-order-source",
      aggregateId: buyerPhone,
      traceId: "buyer-order-trace",
    });
    await sendWhatsAppMessage(db, {
      toPhoneNumber: sellerPhone,
      messageType: "text",
      body: "New Neo order NEO-TEST was created.",
      provider: queuedProvider,
    });
    const command = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE command_type = 'whatsapp_send'");
    assert.ok(command);

    await runDurableWorkerOnce(db, handlers, { now: "2099-07-16T10:00:02.000Z" });
    const delivered = await getOutboxCommand(db, command.id);
    assert.equal(delivered.status, "completed");
    assert.equal(delivered.providerReference, "provider-cross-conversation-2");
    assert.deepEqual(attemptedBodies, ["Existing seller reply", "New Neo order NEO-TEST was created."]);
  } finally {
    await db.close();
  }
});
