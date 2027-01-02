import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { enqueueOutboxCommand, getOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { createCertifiedWhatsAppProvider, providerCertificationGate } from "../src/shared/provider-certification";
import { homesClosedBetaPolicy } from "../src/shared/closed-beta";
import { mockPaymentProvider } from "../src/shared/payments";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import type { RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { createHomesMobileAuthChallenge } from "../src/homes/homes-mobile-auth";
import type { HomesMobileAuthDeliveryPayload } from "../src/homes/homes-mobile-auth-delivery";

const NOW = "2026-11-04T17:00:00.000Z";
const env: RuntimeEnv = { APP_ENV: "staging", APP_URL: "https://staging.invalid", RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: false,
  MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
  HOMES_ENABLED: true, STAGING_OPEN_ACCESS_ENABLED: true, WHATSAPP_DELIVERY_MODE: "outbox", AUTH_SESSION_SECRET: "fixture-secret" };
const route: ChannelRoute = { schemaVersion: "neo-channel-route-v1", routeId: "homes-primary", tenantId: "neo-homes", domain: "homes", channel: "whatsapp",
  provider: "meta", accountId: "homes-account", addressId: "homes-number", environment: "staging", enabled: true,
  eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1",
  operationalProfile: { displayAddress: "+2348000073999", credentialProfileId: "homes", credentialVersion: "v1", featureProfileId: "homes", templateProfileId: "homes", flowProfileId: "homes", evidenceProfileId: "homes" } };

test("open staging never sends an uncertified, unbudgeted Homes sign-in code, and records it as not sent", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const phone = "+2348000073001";
    const challenge = await createHomesMobileAuthChallenge(db, { phoneNumber: phone, codeSecret: env.AUTH_SESSION_SECRET, now: NOW });
    const key = `homes_auth_challenge:${challenge.challengeId}`;
    const payload: HomesMobileAuthDeliveryPayload = { kind: "homes_mobile_auth_v1", challengeId: challenge.challengeId, routeId: route.routeId,
      sourceEventId: key, message: { messageType: "template", toPhoneNumber: phone } };
    const { command } = await enqueueOutboxCommand(db, { tenantId: route.tenantId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1",
      commandType: "whatsapp_send", aggregateType: "homes_auth_challenge", aggregateId: challenge.challengeId, actionId: key, idempotencyKey: key,
      orderingSequence: 0, provider: "meta", payload, now: NOW });
    let sends = 0;
    const raw = { ...mockWhatsAppProvider, name: "meta", sendMessage() { sends++; return { providerMessageId: "must-not-send" }; } };
    const gate = providerCertificationGate(env, { capability: "whatsapp", provider: "meta", environment: "staging",
      adapterVersion: "test", credentialVersion: "v1", callbackUrl: "https://staging.invalid/webhooks/meta" });
    assert.equal(gate.required, true);
    const provider = createCertifiedWhatsAppProvider(db, raw, gate, homesClosedBetaPolicy(env));
    const handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox",
      paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false, homesEnabled: true,
      homesMobileAuth: { env, route }, whatsappProvidersByRouteId: new Map([[route.routeId, provider]]) });
    await runDurableWorkerOnce(db, handlers, { workerId: "open-staging", now: NOW });
    const saved = await getOutboxCommand(db, command.id);
    assert.equal(sends, 0);
    assert.equal(saved.status, "dead_letter", "a refusal before dispatch is not an unknown delivery");
    assert.equal(saved.errorMessage, "WhatsApp verification was not sent.");
    assert.equal(saved.response, undefined, "no send was started");
    assert.equal(JSON.stringify(saved).includes(challenge.code), false);
  } finally { await db.close(); }
});
