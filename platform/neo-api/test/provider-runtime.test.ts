import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { ProviderResponseError, REPLY_PRIORITY, TransientProviderError, claimNextInboxEvent, claimNextOutboxCommand, enqueueOutboxCommand, getInboxEvent, getOutboxCommand, replayOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { openDatabase, openTestDatabase, runMigrations } from "../src/shared/db";
import { createOutboxWhatsAppProvider, createRuntimeWorkerHandlers, receiveWhatsAppCallback, WebhookReceiptError, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockPaymentProvider } from "../src/shared/payments";
import type { NinVerificationProvider } from "../src/shared/nin-verification";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { createMockWhatsAppSignature, createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { mockConversationPlanner, sendWhatsAppMessage } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type WhatsAppOutboundMessage, type WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { answerJson, localProvider, stall } from "./helpers/local-provider";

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

test("signed Meta callbacks bind exact receiving numbers to durable vertical routes and reject unknown numbers", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const secret = "meta-route-secret";
  const provider = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "token", phoneNumberId: "phone-commerce" });
  const channelRoutes = whatsappRouteDirectoryFromEnv({
    APP_ENV: "test",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
      routeId: "homes-primary",
      businessAccountId: "waba-homes",
      phoneNumberId: "phone-homes",
      tenantId: "neo-homes",
      domain: "homes",
      environment: "test",
      eventContractVersion: "neo-homes-provider-events-v1",
      turnContractVersion: "neo-homes-whatsapp-turn-v1",
      displayPhoneNumber: "+2348022222222",
      credentialProfileId: "homes-meta-primary",
      credentialVersion: "homes-meta-test-a",
      featureProfileId: "homes-whatsapp-primary",
      templateProfileId: "homes-templates-primary",
      flowProfileId: "homes-flows-primary",
      evidenceProfileId: "homes-release-primary",
      enabled: true,
    }, {
      routeId: "commerce-primary",
      businessAccountId: "waba-commerce",
      phoneNumberId: "phone-commerce",
      tenantId: "neo",
      domain: "commerce",
      environment: "test",
      eventContractVersion: "neo-commerce-provider-events-v1",
      turnContractVersion: "neo-commerce-whatsapp-turn-v1",
      displayPhoneNumber: "+2348011111111",
      credentialProfileId: "commerce-meta-primary",
      credentialVersion: "commerce-meta-test-a",
      featureProfileId: "commerce-whatsapp-primary",
      templateProfileId: "commerce-templates-primary",
      flowProfileId: "commerce-flows-primary",
      evidenceProfileId: "commerce-release-primary",
      enabled: true,
    }]),
  });
  const body = (businessAccountId: string, phoneNumberId: string, messageId: string) => JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{
      id: businessAccountId,
      changes: [{
        field: "messages",
        value: {
          metadata: { phone_number_id: phoneNumberId },
          messages: [{ id: messageId, from: "2348000000001", type: "text", text: { body: "I need a home" } }],
        },
      }],
    }],
  });
  const signature = (rawBody: string) => `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;

  try {
    const knownBody = body("waba-homes", "phone-homes", "wamid.shared-route");
    const receipt = await receiveWhatsAppCallback(db, {
      provider,
      rawBody: knownBody,
      signature: signature(knownBody),
      channelRoutes,
      environment: "test",
    });
    assert.equal(receipt.event.tenantId, "neo-homes");
    assert.equal(receipt.event.domain, "homes");
    assert.equal(receipt.event.eventContractVersion, "neo-homes-provider-events-v1");
    assert.equal(receipt.event.conversationKey, "homes-primary:+2348000000001");
    const durableRoute = (receipt.event.payload as { channelRoute?: {
      routeId: string;
      turnContractVersion: string;
      operationalProfile: {
        featureProfileId: string;
        templateProfileId: string;
        flowProfileId: string;
        evidenceProfileId: string;
      };
    } }).channelRoute;
    assert.equal(durableRoute?.routeId, "homes-primary");
    assert.equal(durableRoute?.turnContractVersion, "neo-homes-whatsapp-turn-v1");
    assert.deepEqual(durableRoute?.operationalProfile, {
      displayAddress: "+2348022222222",
      credentialProfileId: "homes-meta-primary",
      credentialVersion: "homes-meta-test-a",
      featureProfileId: "homes-whatsapp-primary",
      templateProfileId: "homes-templates-primary",
      flowProfileId: "homes-flows-primary",
      evidenceProfileId: "homes-release-primary",
    });
    assert.equal((await receiveWhatsAppCallback(db, {
      provider,
      rawBody: knownBody,
      signature: signature(knownBody),
      channelRoutes,
      environment: "test",
    })).duplicate, true);

    const commerceBody = body("waba-commerce", "phone-commerce", "wamid.shared-route");
    const commerceReceipt = await receiveWhatsAppCallback(db, {
      provider,
      rawBody: commerceBody,
      signature: signature(commerceBody),
      channelRoutes,
      environment: "test",
    });
    assert.equal(commerceReceipt.duplicate, false);
    assert.equal(commerceReceipt.event.domain, "commerce");
    assert.notEqual(commerceReceipt.event.providerEventId, receipt.event.providerEventId);

    const statusBody = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{
        id: "waba-homes",
        changes: [{ field: "messages", value: { metadata: { phone_number_id: "phone-homes" }, statuses: [{ id: "wamid.homes-reply", status: "delivered" }] } }],
      }],
    });
    const statusReceipt = await receiveWhatsAppCallback(db, {
      provider,
      rawBody: statusBody,
      signature: signature(statusBody),
      channelRoutes,
      environment: "test",
    });
    assert.equal(statusReceipt.event.domain, "homes");
    assert.equal(statusReceipt.event.conversationKey, "homes-primary:status");

    const unknownBody = body("waba-homes", "phone-unknown", "wamid.unknown-route");
    await assert.rejects(() => receiveWhatsAppCallback(db, {
      provider,
      rawBody: unknownBody,
      signature: signature(unknownBody),
      channelRoutes,
      environment: "test",
    }), (error: Error) => error instanceof WebhookReceiptError && error.status === 400 && /not registered/.test(error.message));
    await assert.rejects(() => receiveWhatsAppCallback(db, {
      provider,
      rawBody: knownBody,
      signature: signature(knownBody),
      channelRoutes,
      environment: "production",
    }), (error: Error) => error instanceof WebhookReceiptError && error.status === 400 && /not registered/.test(error.message));
    const missingAddressBody = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: "waba-homes", changes: [{ field: "messages", value: {
        messages: [{ id: "wamid.missing-address", from: "2348000000001", type: "text", text: { body: "I need a home" } }],
      } }] }],
    });
    await assert.rejects(() => receiveWhatsAppCallback(db, {
      provider,
      rawBody: missingAddressBody,
      signature: signature(missingAddressBody),
      channelRoutes,
      environment: "test",
    }), (error: Error) => error instanceof WebhookReceiptError && error.status === 400 && /not registered/.test(error.message));
    const disabledRoutes = whatsappRouteDirectoryFromEnv({
      APP_ENV: "test",
      WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
        routeId: "homes-primary",
        businessAccountId: "waba-homes",
        phoneNumberId: "phone-homes",
        displayPhoneNumber: "+2348022222222",
        tenantId: "neo-homes",
        domain: "homes",
        environment: "test",
        eventContractVersion: "neo-homes-provider-events-v1",
        turnContractVersion: "neo-homes-whatsapp-turn-v1",
        credentialProfileId: "homes-meta-primary",
        credentialVersion: "homes-meta-test-a",
        featureProfileId: "homes-whatsapp-primary",
        templateProfileId: "homes-templates-primary",
        flowProfileId: "homes-flows-primary",
        evidenceProfileId: "homes-release-primary",
        enabled: false,
      }]),
    });
    await assert.rejects(() => receiveWhatsAppCallback(db, {
      provider,
      rawBody: knownBody,
      signature: signature(knownBody),
      channelRoutes: disabledRoutes,
      environment: "test",
    }), (error: Error) => error instanceof WebhookReceiptError && error.status === 400 && /not registered/.test(error.message));
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inbox_events"))?.count, 3);
  } finally {
    await db.close();
  }
});

test("a routed Homes message executes the Homes module and never creates Commerce state", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const secret = "meta-homes-runtime-secret";
  const metaProvider = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "token", phoneNumberId: "phone-commerce" });
  let delivered: WhatsAppOutboundMessage | undefined;
  let defaultProviderSends = 0;
  const provider: WhatsAppProvider = {
    ...metaProvider,
    sendMessage(message) {
      defaultProviderSends += 1;
      return { providerMessageId: "wamid.wrong-default-reply", rawPayload: { accepted: true, message } };
    },
  };
  const homesProvider: WhatsAppProvider = {
    ...metaProvider,
    sendMessage(message) {
      delivered = message;
      return { providerMessageId: "wamid.homes-reply", rawPayload: { accepted: true } };
    },
  };
  const channelRoutes = whatsappRouteDirectoryFromEnv({
    APP_ENV: "test",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
      routeId: "homes-primary",
      businessAccountId: "waba-homes",
      phoneNumberId: "phone-homes",
      tenantId: "neo-homes",
      domain: "homes",
      environment: "test",
      eventContractVersion: "neo-homes-provider-events-v1",
      turnContractVersion: "neo-homes-whatsapp-turn-v1",
      displayPhoneNumber: "+2348022222222",
      credentialProfileId: "homes-meta-primary",
      credentialVersion: "homes-meta-test-a",
      featureProfileId: "homes-whatsapp-primary",
      templateProfileId: "homes-templates-primary",
      flowProfileId: "homes-flows-primary",
      evidenceProfileId: "homes-release-primary",
      enabled: true,
    }]),
  });
  const rawBody = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{
      id: "waba-homes",
      changes: [{
        field: "messages",
        value: {
          metadata: { phone_number_id: "phone-homes" },
          messages: [{ id: "wamid.homes-runtime", from: "2348000000001", type: "text", text: { body: "I am moving out of my apartment" } }],
        },
      }],
    }],
  });
  const signature = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;

  try {
    const receipt = await receiveWhatsAppCallback(db, {
      provider,
      rawBody,
      signature,
      channelRoutes,
      environment: "test",
    });
    const result = await runDurableWorkerOnce(db, createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider,
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
      homesEnabled: true,
      homesSupplyEnabled: true,
      homesDemandEnabled: true,
      homesMatchingEnabled: true,
      whatsappProvidersByRouteId: new Map([["homes-primary", homesProvider]]),
    }));

    assert.equal(result.inbox?.id, receipt.event.id);
    assert.equal(result.inbox?.status, "completed");
    assert.equal(result.outbox?.domain, "homes");
    assert.equal(result.outbox?.tenantId, "neo-homes");
    assert.equal(result.outbox?.commandContractVersion, "neo-homes-provider-commands-v1");
    assert.equal(result.outbox?.status, "completed");
    assert.equal((result.outbox?.payload as { routeId?: string }).routeId, "homes-primary");
    assert.equal(defaultProviderSends, 0);
    assert.equal(delivered?.channelAddress?.businessAccountId, "waba-homes");
    assert.equal(delivered?.channelAddress?.phoneNumberId, "phone-homes");
    assert.equal(delivered?.channelAddress?.routeId, "homes-primary");
    assert.match(delivered?.body ?? "", /Share the property's WhatsApp location/);
    // Signed Homes entry resolves the one canonical Neo identity (no product role), never Commerce state.
    assert.deepEqual(await db.query("SELECT u.roles_json FROM users u JOIN homes_participants p ON p.user_id = u.id"), [{ roles_json: "[]" }]);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listings"))?.count, 1);
    const lifecycle = await db.query<{ metadata_json: string }>(
      "SELECT metadata_json FROM platform_lifecycle_events WHERE domain = 'homes' AND source_type IN ('inbox_event','outbox_command') ORDER BY occurred_at, id",
    );
    assert.deepEqual(lifecycle, []);
    assert.equal(result.outbox?.traceId, receipt.event.traceId);
  } finally {
    await db.close();
  }
});

test("MV-07 disabled Homes flags consume the exact routed receipt with zero Homes mutation or reply", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const secret = "meta-homes-disabled-secret";
  const provider = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "homes-token", phoneNumberId: "phone-homes" });
  const channelRoutes = whatsappRouteDirectoryFromEnv({
    APP_ENV: "test",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
      routeId: "homes-primary", businessAccountId: "waba-homes", phoneNumberId: "phone-homes", displayPhoneNumber: "+2348022222222",
      tenantId: "neo-homes", domain: "homes", environment: "test", eventContractVersion: "neo-homes-provider-events-v1",
      turnContractVersion: "neo-homes-whatsapp-turn-v1", credentialProfileId: "homes-meta-primary", credentialVersion: "homes-meta-test-a",
      featureProfileId: "homes-whatsapp-primary", templateProfileId: "homes-templates-primary", flowProfileId: "homes-flows-primary",
      evidenceProfileId: "homes-release-primary", enabled: true,
    }]),
  });
  const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "waba-homes", changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "phone-homes" },
    messages: [{ id: "wamid.homes-disabled", from: "2348000000001", type: "text", text: { body: "I am moving out" } }],
  } }] }] });
  try {
    await receiveWhatsAppCallback(db, { provider, rawBody, signature: `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`, channelRoutes, environment: "test" });
    const result = await runDurableWorkerOnce(db, createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true,
    }));
    assert.equal(result.inbox?.outcome, "homes_disabled");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_participants"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_listings"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM homes_search_subscriptions"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands"))?.count, 0);
  } finally { await db.close(); }
});

test("the same phone has isolated Commerce and Homes conversations and replies through each receiving number", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const secret = "meta-cross-number-secret";
  const baseProvider = createMetaWhatsAppProvider({ appSecret: secret, accessToken: "unused", phoneNumberId: "phone-commerce" });
  const sends: Array<{ route: "commerce" | "homes"; message: WhatsAppOutboundMessage }> = [];
  const commerceProvider: WhatsAppProvider = {
    ...baseProvider,
    sendMessage(message) {
      sends.push({ route: "commerce", message });
      return { providerMessageId: "wamid.commerce-cross-number", rawPayload: { accepted: true } };
    },
  };
  const homesProvider: WhatsAppProvider = {
    ...baseProvider,
    sendMessage(message) {
      sends.push({ route: "homes", message });
      return { providerMessageId: `wamid.homes-cross-number-${sends.length}`, rawPayload: { accepted: true } };
    },
  };
  const channelRoutes = whatsappRouteDirectoryFromEnv({
    APP_ENV: "test",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
      routeId: "commerce-primary",
      businessAccountId: "waba-commerce",
      phoneNumberId: "phone-commerce",
      displayPhoneNumber: "+2348011111111",
      tenantId: "neo",
      domain: "commerce",
      environment: "test",
      eventContractVersion: "neo-commerce-provider-events-v1",
      turnContractVersion: "neo-commerce-whatsapp-turn-v1",
      credentialProfileId: "commerce-meta-primary",
      credentialVersion: "commerce-meta-test-a",
      featureProfileId: "commerce-whatsapp-primary",
      templateProfileId: "commerce-templates-primary",
      flowProfileId: "commerce-flows-primary",
      evidenceProfileId: "commerce-release-primary",
      enabled: true,
    }, {
      routeId: "homes-primary",
      businessAccountId: "waba-homes",
      phoneNumberId: "phone-homes",
      displayPhoneNumber: "+2348022222222",
      tenantId: "neo",
      domain: "homes",
      environment: "test",
      eventContractVersion: "neo-homes-provider-events-v1",
      turnContractVersion: "neo-homes-whatsapp-turn-v1",
      credentialProfileId: "homes-meta-primary",
      credentialVersion: "homes-meta-test-a",
      featureProfileId: "homes-whatsapp-primary",
      templateProfileId: "homes-templates-primary",
      flowProfileId: "homes-flows-primary",
      evidenceProfileId: "homes-release-primary",
      enabled: true,
    }]),
  });
  const body = (waba: string, phone: string, id: string, text: string, timestamp = id.endsWith("commerce") ? "1785758400" : "1785758401") => JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{
      id: waba,
      changes: [{
        field: "messages",
        value: {
          metadata: { phone_number_id: phone },
          messages: [{ id, from: "2348000000001", timestamp, type: "text", text: { body: text } }],
        },
      }],
    }],
  });
  const signature = (rawBody: string) => `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;

  try {
    // Both Commerce messages carry the same second. The unknown second message gets a clarification on the same route.
    const commerceBody = body("waba-commerce", "phone-commerce", "wamid.same-user-commerce", "Hello Neo");
    const commerceHomesIntentBody = body("waba-commerce", "phone-commerce", "wamid.homes-intent-commerce", "I am moving out of my apartment");
    const homesGreetingBody = body("waba-homes", "phone-homes", "wamid.greeting-homes", "Hello");
    const homesBody = body("waba-homes", "phone-homes", "wamid.same-user-homes", "I need a two bedroom home", "1785758402");
    await receiveWhatsAppCallback(db, { provider: commerceProvider, rawBody: commerceBody, signature: signature(commerceBody), channelRoutes, environment: "test" });
    await receiveWhatsAppCallback(db, { provider: commerceProvider, rawBody: commerceHomesIntentBody, signature: signature(commerceHomesIntentBody), channelRoutes, environment: "test" });
    await receiveWhatsAppCallback(db, { provider: commerceProvider, rawBody: homesGreetingBody, signature: signature(homesGreetingBody), channelRoutes, environment: "test" });
    await receiveWhatsAppCallback(db, { provider: commerceProvider, rawBody: homesBody, signature: signature(homesBody), channelRoutes, environment: "test" });

    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: commerceProvider,
      whatsappProvidersByRouteId: new Map([
        ["commerce-primary", commerceProvider],
        ["homes-primary", homesProvider],
      ]),
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
      homesEnabled: true,
      homesSupplyEnabled: true,
      homesDemandEnabled: true,
      homesMatchingEnabled: true,
    });
    for (let index = 0; index < 8; index += 1) {
      const result = await runDurableWorkerOnce(db, handlers);
      if (!result.inbox && !result.outbox) break;
    }

    const sessions = await db.query<{ domain: string; conversation_identity: string }>(
      "SELECT domain, conversation_identity FROM chat_sessions ORDER BY domain, conversation_identity",
    );
    assert.deepEqual(sessions, [{ domain: "commerce", conversation_identity: "whatsapp:commerce-primary:+2348000000001" }]);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 1);
    assert.deepEqual(await db.query<{ domain: string; count: number }>(
      "SELECT domain, COUNT(*) AS count FROM inbox_events WHERE event_type = 'whatsapp_message' GROUP BY domain ORDER BY domain",
    ), [{ domain: "commerce", count: 2 }, { domain: "homes", count: 2 }]);
    assert.deepEqual(sends.map((send) => [send.route, send.message.channelAddress?.routeId, send.message.channelAddress?.phoneNumberId]), [
      ["commerce", "commerce-primary", "phone-commerce"],
      ["commerce", "commerce-primary", "phone-commerce"],
      ["homes", "homes-primary", "phone-homes"],
      ["homes", "homes-primary", "phone-homes"],
    ]);
    const commerceGreeting = sends[0]?.message;
    assert.equal(commerceGreeting?.body, "Hello! I’m Neo. Tell me what you need, and I’ll help you get it done.");
    assert.equal(commerceGreeting?.messageType, "text");
    assert.equal(commerceGreeting?.interactive, undefined);
    assert.equal(sends[1]?.message.body, "What would you like me to check? Please tell me a little more.");
    const homesGreeting = sends[2]?.message;
    assert.equal(homesGreeting?.body, "Hi, I’m Neo. I’m still being tested, so I can’t promise what I can do yet. Tell me what you need.");
    assert.equal(homesGreeting?.interactive, undefined);
    assert.equal(sends.filter((send) => send.route === "commerce").every((send) => !/share the property's whatsapp location|apartment type/i.test(send.message.body ?? "")), true);
    assert.match(sends[3]?.message.body ?? "", /area|reference location/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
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

test("Commerce open beta processes and replies to any valid WhatsApp sender", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const rawBody = JSON.stringify({ eventId: "commerce-open-beta", providerMessageId: "wamid-open-beta", fromPhoneNumber: "+447700900123", messageType: "text", body: "hello" });
  try {
    await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: mockWhatsAppProvider,
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
      closedBeta: { enabled: true, phoneNumbers: new Set(), sandboxLogisticsEnabled: false, sandboxPayoutsEnabled: false, allowDurableEnrollments: false, allowAnyPhone: true },
    });
    const processed = await runDurableWorkerOnce(db, handlers);
    assert.equal(processed.inbox?.outcome, "processed");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM users"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type = 'whatsapp_send'"))?.count, 1);
    await runDurableWorkerOnce(db, handlers);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events WHERE direction = 'outbound'"))?.count, 1);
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

test("a Homes retry cannot block or borrow the Commerce sender for the same phone", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let homesAttempts = 0;
  let commerceSends = 0;
  const homesProvider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage() {
      homesAttempts += 1;
      throw new TransientProviderError("temporary Homes sender outage");
    },
  };
  const commerceProvider: WhatsAppProvider = {
    ...mockWhatsAppProvider,
    sendMessage(message) {
      commerceSends += 1;
      assert.equal(message.channelAddress?.routeId, "commerce-primary");
      assert.equal(message.channelAddress?.phoneNumberId, "phone-commerce");
      return { providerMessageId: "wamid.commerce-during-homes-retry", rawPayload: { accepted: true } };
    },
  };
  try {
    const homes = (await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
      tenantId: "neo",
      domain: "homes",
      commandContractVersion: "neo-homes-provider-commands-v1",
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: "homes-primary:+2348000000001",
      payload: {
        routeId: "homes-primary",
        message: {
          toPhoneNumber: "+2348000000001",
          messageType: "text",
          body: "Homes reply",
          channelAddress: { businessAccountId: "waba-homes", phoneNumberId: "phone-homes", routeId: "homes-primary" },
        },
      },
      idempotencyKey: "homes-primary:retry-isolation",
      orderingSequence: 0,
      provider: homesProvider.name,
    })).command;
    const commerce = (await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
      tenantId: "neo",
      domain: "commerce",
      commandContractVersion: "neo-commerce-provider-commands-v1",
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: "commerce-primary:+2348000000001",
      payload: {
        routeId: "commerce-primary",
        message: {
          toPhoneNumber: "+2348000000001",
          messageType: "text",
          body: "Commerce reply",
          channelAddress: { businessAccountId: "waba-commerce", phoneNumberId: "phone-commerce", routeId: "commerce-primary" },
        },
      },
      idempotencyKey: "commerce-primary:retry-isolation",
      orderingSequence: 0,
      provider: commerceProvider.name,
    })).command;
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: commerceProvider,
      whatsappProvidersByRouteId: new Map([
        ["homes-primary", homesProvider],
        ["commerce-primary", commerceProvider],
      ]),
      paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
    });

    await runDurableWorkerOnce(db, handlers);
    assert.equal((await getOutboxCommand(db, homes.id)).status, "retry");
    assert.equal(homesAttempts, 1);
    assert.equal(commerceSends, 0);

    await runDurableWorkerOnce(db, handlers);
    assert.equal((await getOutboxCommand(db, homes.id)).status, "retry");
    assert.equal((await getOutboxCommand(db, commerce.id)).status, "completed");
    assert.equal(homesAttempts, 1);
    assert.equal(commerceSends, 1);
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
    requests.push(JSON.parse(await new Response(init?.body).text()) as Record<string, any>);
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
      priority: REPLY_PRIORITY,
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
    assert.equal(pendingFallback.priority, REPLY_PRIORITY);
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
    assert.equal(attemptedBodies[0], "Hello! I’m Neo. Tell me what you need, and I’ll help you get it done.");

    const secondCommand = await db.queryOne<{ id: string }>("SELECT id FROM outbox_commands WHERE id <> $1", [firstCommand.id]);
    assert.ok(secondCommand);
    assert.equal((await getOutboxCommand(db, secondCommand.id)).status, "pending");
    await callback("other-phone-source", "Hello Neo", "2026-07-16T10:00:02.000Z", "102", "+2348000000044");
    const latestDelivery = await runDurableWorkerOnce(db, handlers);
    assert.equal(latestDelivery.outbox?.id, secondCommand.id);
    assert.equal(attemptedBodies.length, 2);
    assert.equal(attemptedBodies[1], "Good morning! Good to hear from you. What do you need?");
    await runDurableWorkerOnce(db, handlers);
    assert.equal(attemptedBodies.length, 3);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE status = 'completed'"))?.count, 3);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions"))?.count, 2);
  } finally {
    await db.close();
  }
});

test("a WhatsApp send that stalls after its headers is never sent again and does not hold the next reply", async (t) => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    const local = await localProvider(t, (response, _request, body) => body.includes("First reply")
      ? stall(response) : answerJson(response, { messages: [{ id: "wamid.second" }] }));
    const meta = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "phone", graphApiBaseUrl: local.url });
    const provider: WhatsAppProvider = {
      ...meta,
      sendMessage: (message) => meta.sendMessage({ ...message, commandContext: { ...message.commandContext!, timeoutMs: 200 } }),
    };
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox",
      automatedCommerceWritesEnabled: true,
    });
    const ids: string[] = [];
    for (const body of ["First reply", "Second reply"]) {
      const { command } = await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
        commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: "+2348000000047", orderingSequence: ids.length, provider: "meta",
        payload: { message: { toPhoneNumber: "+2348000000047", messageType: "text", body }, sourceEventId: `source-${body}` }, idempotencyKey: body,
      });
      ids.push(command.id);
    }
    const startedAt = performance.now();
    await runDurableWorkerOnce(db, handlers, { now: "2099-07-16T10:00:00.000Z" });
    assert.ok(await local.requests[0]!.closed - startedAt < 3_000, "the stalled send held the worker");
    // Hours later nothing sends it again, and the person still gets the next reply.
    for (const hour of [11, 12, 13]) await runDurableWorkerOnce(db, handlers, { now: `2099-07-16T${hour}:00:00.000Z` });

    assert.deepEqual(local.requests.map(({ body }) => (JSON.parse(body) as { text: { body: string } }).text.body), ["First reply", "Second reply"]);
    const [stalled, next] = await Promise.all(ids.map((id) => getOutboxCommand(db, id)));
    assert.deepEqual([stalled!.status, stalled!.attempts, stalled!.errorMessage], ["dead_letter", 1, "WhatsApp answered the send but did not finish its answer."]);
    assert.deepEqual([next!.status, next!.providerReference], ["completed", "wamid.second"]);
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

test("an answer to a buyer who just wrote is a reply; every other send keeps the standard place", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
    conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox",
    logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true,
  });
  try {
    await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: "other-person", payload: { message: { toPhoneNumber: "+2348000000061" } },
      idempotencyKey: "alert-for-somebody-else", orderingSequence: 0, provider: "mock",
    });
    const rawBody = JSON.stringify({ eventId: "reply-priority", providerMessageId: "reply-priority", fromPhoneNumber: "+2348000000060", messageType: "text", body: "Hello Neo" });
    await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
    await handlers.inbox((await claimNextInboxEvent(db, "turn"))!);
    const reply = await db.queryOne<{ priority: number }>("SELECT priority FROM outbox_commands WHERE aggregate_id LIKE '%8000000060'");
    assert.equal(reply?.priority, REPLY_PRIORITY);

    const send = async (sourceEventId: string, toPhoneNumber: string, replyTo?: string) => {
      const provider = createOutboxWhatsAppProvider(db, mockWhatsAppProvider, { sourceEventId, aggregateId: sourceEventId, traceId: sourceEventId, replyTo });
      await provider.sendMessage({ toPhoneNumber, messageType: "text", body: "Order update" });
      return (await db.queryOne<{ priority: number }>("SELECT priority FROM outbox_commands WHERE aggregate_id = $1", [sourceEventId]))?.priority;
    };
    assert.equal(await send("payment-notice", "+2348000000062"), 100);
    assert.equal(await send("notice-to-the-other-side", "+2348000000063", "+2348000000064"), 100);
  } finally {
    await db.close();
  }
});

test("a reply never passes an older message waiting for the same person", async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let count = 0;
  // Each case is a new person with one older row, then a reply. Returns the reply priority.
  const replyAfter = async (older: { commandType?: "whatsapp_send" | "payment_initialize" | "domain_notification" | "neo_notification" | "neo_application_message"; byPerson?: boolean; priority?: number; status?: string; notBefore?: string }) => {
    const index = ++count;
    const phone = `+23480000007${String(index).padStart(2, "0")}`;
    const person = `person-${index}`;
    const at = "2026-07-14T10:00:00.000Z";
    const { command } = await enqueueOutboxCommand(db, {
      commandType: older.commandType ?? "whatsapp_send", aggregateType: "older", aggregateId: `older-${index}`,
      payload: older.byPerson ? { recipientParticipantId: person } : { message: { toPhoneNumber: phone } },
      idempotencyKey: `older-${index}`, orderingSequence: 0, priority: older.priority, provider: "mock", now: at, notBefore: older.notBefore,
    });
    if (older.status) await db.execute("UPDATE outbox_commands SET status = $1 WHERE id = $2", [older.status, command.id]);
    await db.transaction(async (tx) => {
      // Only the columns the reply lookup reads matter here, so the parent rows are left out.
      await tx.execute("SET LOCAL session_replication_role = replica");
      await tx.execute("INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) VALUES ($1, 'neo', $2, 'whatsapp', $3, $3)", [person, phone, at]);
      await tx.execute("INSERT INTO users (id, phone_number, roles_json, created_at, updated_at) VALUES ($1, $2, '[]', $3, $3)", [person, phone, at]);
      if (older.commandType === "neo_notification") await tx.execute(
        "INSERT INTO neo_notification_deliveries (id, participant_id, route_id, outbox_id, created_at, updated_at) VALUES ($1, $1, 'route', $2, $3, $3)", [person, command.id, at]);
      if (older.commandType === "neo_application_message") await tx.execute(
        `INSERT INTO neo_application_messages (id, workspace_id, instance_id, submission_id, recipient_user_id, channel, purpose, template_id, occurrence_key, outbox_id, status, estimated_minor_units, currency, created_at)
         VALUES ($1, 'w', 'i', 's', $1, 'whatsapp', 'utility', 't', $1, $2, 'queued', 0, 'NGN', $3)`, [person, command.id, at]);
    });
    await createOutboxWhatsAppProvider(db, mockWhatsAppProvider, { sourceEventId: `turn-${index}`, aggregateId: phone, traceId: `turn-${index}`, replyTo: phone })
      .sendMessage({ toPhoneNumber: phone, messageType: "text", body: "Reply" });
    return (await db.queryOne<{ priority: number }>("SELECT priority FROM outbox_commands WHERE aggregate_id = $1", [phone]))?.priority;
  };
  try {
    assert.equal(await replyAfter({}), 100, "an alert, photo or reply queued before this change");
    assert.equal(await replyAfter({ status: "retry" }), 100, "a retry that is due");
    assert.equal(await replyAfter({ commandType: "domain_notification", byPerson: true }), 100, "an introduction, which names the person by ID");
    assert.equal(await replyAfter({ commandType: "neo_notification", byPerson: true }), 100, "a notification");
    assert.equal(await replyAfter({ commandType: "neo_application_message", byPerson: true }), 100, "a programme message");
    // In an equal place the older row goes first. The last two kinds need their own workers, so they are not claimed here.
    const order: string[] = [];
    for (let command = await claimNextOutboxCommand(db, "worker"); command; command = await claimNextOutboxCommand(db, "worker")) order.push(command.aggregateId);
    for (let index = 1; index <= 3; index++) {
      assert.ok(order.includes(`older-${index}`));
      assert.ok(order.indexOf(`older-${index}`) < order.indexOf(`+23480000007${String(index).padStart(2, "0")}`), `person ${index}: ${order.join(", ")}`);
    }

    assert.equal(await replyAfter({ status: "retry", notBefore: "2099-01-01T00:00:00.000Z" }), 100, "a retry that is not due yet");
    assert.equal(await replyAfter({ status: "processing" }), 100, "a message being sent now");
    assert.equal(await replyAfter({ commandType: "payment_initialize" }), REPLY_PRIORITY, "a payment job is not a message, so checkout replies stay ahead");
    assert.equal(await replyAfter({ priority: 10 }), REPLY_PRIORITY, "a paid-pass alert already goes first");
    assert.equal(await replyAfter({ priority: 20 }), REPLY_PRIORITY, "an action-required notification already goes first");
    assert.equal(await replyAfter({ notBefore: "2099-01-01T00:00:00.000Z" }), REPLY_PRIORITY, "a deferred row is not due");
    assert.equal(await replyAfter({ status: "dead_letter" }), REPLY_PRIORITY, "a dead row will not be sent");
    assert.equal(await replyAfter({ status: "completed" }), REPLY_PRIORITY, "a finished row was sent");
  } finally {
    await db.close();
  }
});
