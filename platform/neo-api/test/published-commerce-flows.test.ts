import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { openTestDatabase, runMigrations } from "../src/shared/db";
import { claimNextInboxEvent } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { channelRoutesById } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { declaredCommerceFlows, publishedCommerceFlowIds } from "../src/shared/published-commerce-flows";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { seedExistingSeller } from "./support/existing-seller";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

const commerceRoute = (routeId: string, businessAccountId: string, phoneNumberId: string) => ({
  routeId, businessAccountId, phoneNumberId, tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1",
  displayPhoneNumber: `+23480${phoneNumberId.length}0000000`, credentialProfileId: `${routeId}-meta`, credentialVersion: "test-a",
  featureProfileId: "commerce-whatsapp", templateProfileId: "commerce-templates", flowProfileId: "commerce-flows",
  evidenceProfileId: "commerce-release", enabled: true,
});
const channelRoutes = whatsappRouteDirectoryFromEnv({
  APP_ENV: "test",
  WHATSAPP_NUMBER_ROUTES: JSON.stringify([
    commerceRoute("commerce-primary", "waba-published", "phone-published"),
    commerceRoute("commerce-second", "waba-other", "phone-other"),
  ]),
});
const routes = channelRoutesById(channelRoutes);
const env = {
  APP_ENV: "test" as const,
  META_WHATSAPP_BUSINESS_ACCOUNT_ID: "waba-published",
  META_WHATSAPP_ADDRESS_FLOW_ID: "flow-address",
  META_WHATSAPP_VERIFICATION_FLOW_ID: "flow-verification",
};
const configured = { addressFlowId: "flow-address", verificationFlowId: "flow-verification" };

test("configured Flows are declared only for Commerce routes on the publishing account and environment", () => {
  const declared = declaredCommerceFlows(env, routes.values());
  const published = publishedCommerceFlowIds(configured, declared, routes.get("commerce-primary"));
  assert.equal(published.addressFlowId, "flow-address");
  assert.equal(published.verificationFlowId, "flow-verification");
  assert.equal(published.paymentFlowId, undefined);

  for (const route of [routes.get("commerce-second")!, { ...routes.get("commerce-primary")!, environment: "staging" }]) {
    assert.deepEqual(Object.values(publishedCommerceFlowIds(configured, declared, route)).filter(Boolean), []);
  }
  // Another purpose's Flow id is not usable in this one.
  assert.equal(publishedCommerceFlowIds({ addressFlowId: "flow-verification" }, declared, routes.get("commerce-primary")).addressFlowId, undefined);
  // With nothing to check against, the configured ids stay as they were.
  assert.equal(declaredCommerceFlows({ ...env, META_WHATSAPP_BUSINESS_ACCOUNT_ID: undefined }, routes.values()), undefined);
  assert.equal(publishedCommerceFlowIds(configured, declared, undefined).addressFlowId, "flow-address");
});

test("Flow ids that no enabled Commerce route can use are reported at startup", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  declaredCommerceFlows(env, routes.values());
  declaredCommerceFlows({ APP_ENV: "test", META_WHATSAPP_BUSINESS_ACCOUNT_ID: "waba-unknown" }, routes.values());
  declaredCommerceFlows({ ...env, META_WHATSAPP_BUSINESS_ACCOUNT_ID: undefined }, routes.values());
  assert.equal(warn.mock.callCount(), 0);

  declaredCommerceFlows({ ...env, META_WHATSAPP_BUSINESS_ACCOUNT_ID: "waba-unknown" }, routes.values());
  declaredCommerceFlows(env, [{ ...routes.get("commerce-primary")!, enabled: false }, routes.get("commerce-second")!]);
  assert.equal(warn.mock.callCount(), 2);
  const line = String(warn.mock.calls[0]!.arguments[0]);
  assert.deepEqual(JSON.parse(line), {
    event: "commerce.flows.no_publishing_route",
    configured: ["META_WHATSAPP_ADDRESS_FLOW_ID", "META_WHATSAPP_VERIFICATION_FLOW_ID"],
  });
  assert.doesNotMatch(line, /flow-address|waba-/);
});

for (const [accountId, phoneNumberId, expected] of [["waba-published", "phone-published", "flow"], ["waba-other", "phone-other", "text"]] as const) {
  test(`a seller verification request on ${accountId} is answered with ${expected}`, async () => {
    const db = openTestDatabase();
    await runMigrations(db);
    const secret = "flow-route-test-secret";
    const sent: WhatsAppOutboundMessage[] = [];
    try {
      await seedExistingSeller(db, "+2348019191919");
      const rawBody = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [{ id: accountId, changes: [{ field: "messages", value: {
          metadata: { phone_number_id: phoneNumberId },
          messages: [{ id: `wamid.${accountId}`, from: "2348019191919", type: "text", text: { body: "Verify my shop" } }],
        } }] }],
      });
      await receiveWhatsAppCallback(db, {
        provider: createMetaWhatsAppProvider({ accessToken: "unused", phoneNumberId: "phone-published", appSecret: secret }),
        rawBody, signature: `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`, channelRoutes, environment: "test",
      });
      const handlers = createRuntimeWorkerHandlers(db, {
        whatsappProvider: { ...mockWhatsAppProvider, sendMessage(message) { sent.push(message); return { providerMessageId: `sent-${sent.length}`, rawPayload: {} }; } },
        paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
        whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true,
        identityHashSecret: "flow-route-identity-secret", ...configured, publishedFlows: declaredCommerceFlows(env, routes.values()),
      });
      const claimed = await claimNextInboxEvent(db, "flow-route-worker", {});
      assert.ok(claimed);
      await handlers.inbox(claimed!);

      const reply = sent.at(-1);
      if (expected === "flow") {
        assert.equal(reply?.interactive?.type, "flow");
        assert.equal(reply?.interactive?.type === "flow" ? reply.interactive.flowId : undefined, "flow-verification");
      } else {
        assert.notEqual(reply?.interactive?.type, "flow");
        assert.match(reply?.body ?? "", /verification is unavailable.*No identity data was collected/is);
      }
    } finally {
      await db.close();
    }
  });
}
