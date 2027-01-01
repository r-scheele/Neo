import "./support/block-network";
import assert from "node:assert/strict";
import { test } from "node:test";

import { composeItemAlerts, type ItemAlertPermission } from "../src/entry/item-alerts";
import type { AppDatabase } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { decideNotificationDelivery, DEFAULT_NOTIFICATION_PREFERENCES } from "../src/shared/notifications/policy";
import { defineChannelRoute } from "../src/shared/platform/channel-routing";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const route = defineChannelRoute({
  schemaVersion: "neo-channel-route-v1", routeId: "commerce-test", channel: "whatsapp", provider: "meta",
  accountId: "test-business", addressId: "test-number", tenantId: "neo", domain: "commerce", environment: "test",
  eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1", enabled: true,
  operationalProfile: { displayAddress: "+2348019000011", credentialProfileId: "fake", credentialVersion: "v1",
    featureProfileId: "test", templateProfileId: "test", flowProfileId: "test", evidenceProfileId: "test" },
});
const now = "2031-01-15T11:00:00.000Z";
const site = { tenantId: "neo", origin: "https://shop.example.test", deployed: true as const };
const intent = {
  version: 1 as const, participantId: "buyer", routeId: route.routeId, purpose: "item_match_alerts" as const,
  eventType: "item_match" as const, eventId: "e", data: { count: 1 }, priority: "normal" as const, sensitivity: "public" as const,
  language: "en", cost: { estimatedMinor: null, currency: "NGN" }, expiresAt: "2031-02-01T00:00:00.000Z",
  correlationId: "c", timezone: "Africa/Lagos", delivery: { mode: "immediate" as const },
};
const decide = (extra: { sessionOnly?: boolean; lastInboundAt?: string }) => decideNotificationDelivery({
  intents: [intent as never], now, route, preferences: DEFAULT_NOTIFICATION_PREFERENCES, consent: true, identityValid: true,
  taskRelevant: true, entitled: true, superseded: false, duplicate: false, sentToday: 0, providerEligible: true,
  budgetAvailable: true, templates: [], maxTemplateAgeMs: 1, ...extra,
}).eligibility;

test("a free-only match alert goes inside the window or not at all; a paid one never goes free-form", () => {
  const open = "2031-01-15T10:00:00.000Z";
  assert.deepEqual(decide({ sessionOnly: true, lastInboundAt: open }), { mode: "in_session" });
  assert.equal(decide({ lastInboundAt: open }).mode, "blocked");
  assert.equal(decide({ sessionOnly: true, lastInboundAt: "2031-01-14T11:00:00.000Z" }).mode, "blocked");
  assert.equal(decide({ sessionOnly: true }).mode, "blocked");
});

test("free composition holds no money and refuses any price above zero", async () => {
  const paid = { allowsCost: async () => assert.fail("paid approval read"), reserve: async () => assert.fail("money held") };
  const permission: ItemAlertPermission = { routeId: route.routeId, ...paid, free: async () => true };
  const composed = composeItemAlerts({} as AppDatabase, readEnv({ APP_ENV: "test", MOCK_WHATSAPP_PROVIDER: "true", DATABASE_URL: "postgresql://unused:unused@127.0.0.1:1/unused" }),
    site, new Map([[route.routeId, route]]),
    new Map([[route.routeId, mockWhatsAppProvider]]), new Map(), permission);
  assert.ok(composed);
  const { runtime } = composed;
  assert.equal(runtime.sessionOnly!(intent as never), true);
  const send = { intents: [intent], category: "service" as const, estimatedMinor: 0, at: now };
  assert.equal(await runtime.reserve!({} as AppDatabase, send as never), true);
  assert.equal(await runtime.reserve!({} as AppDatabase, { ...send, estimatedMinor: null } as never), true);
  for (const bad of [{ estimatedMinor: 1 }, { category: "marketing" as const }]) {
    assert.equal(await runtime.reserve!({} as AppDatabase, { ...send, ...bad } as never), false);
    assert.equal(runtime.stillAuthorised!([intent as never], now, { ...send, ...bad } as never), false);
  }
  // Even with a yes from the free check, a notice that names no current listing is not sent. The chain test
  // covers the check saying no.
  const held = { transaction: async (run: (tx: AppDatabase) => unknown) => run({ queryOne: async () => undefined } as never) };
  assert.equal(await runtime.sendStillFree!(held as never, [intent as never], now), false);
});
