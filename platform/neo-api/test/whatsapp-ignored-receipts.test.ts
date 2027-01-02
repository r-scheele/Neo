import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createNeoRegistrationQueue } from "../../../whatsapp/neo-registration/src/registration";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { claimNextInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { CHANNEL_ROUTE_SCHEMA_VERSION, createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

const meta = { ...mockWhatsAppProvider, name: "meta" as const, verifyWebhookSignature: () => true };

function route(domain: string, contract: `${string}-v${number}`) {
  return defineChannelRoute({
    schemaVersion: CHANNEL_ROUTE_SCHEMA_VERSION, routeId: `${domain}-primary`, channel: "whatsapp", provider: "meta", accountId: `waba-${domain}`, addressId: `phone-${domain}`,
    tenantId: "neo", domain, environment: "test", eventContractVersion: contract, turnContractVersion: `${domain}-whatsapp-turn-v1`,
    operationalProfile: {
      displayAddress: `+234800000000${domain.length % 10}`, credentialProfileId: `${domain}-credential`, credentialVersion: `${domain}-test-a`,
      featureProfileId: `${domain}-feature`, templateProfileId: `${domain}-templates`, flowProfileId: `${domain}-flows`, evidenceProfileId: `${domain}-evidence`,
    },
    enabled: true,
  });
}

// A failed status matches no command on any route, so it takes the ignored path.
function statusBody(domain: string, id: string) {
  return JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: `waba-${domain}`, changes: [{ field: "messages", value: {
    messaging_product: "whatsapp", metadata: { display_phone_number: "2348000000000", phone_number_id: `phone-${domain}` },
    statuses: [{ id, status: "failed", timestamp: "1798219000", recipient_id: "2348000000001" }],
  } }] }] });
}

type Row = { id: string; status: string; attempts: number; outcome: string | null; result_json: string | null; completed_at: string | null; error_type: string | null };

test("an ignored WhatsApp delivery is stored completed, exactly as its domain handler would settle it", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const routes = [
      route("commerce", "neo-commerce-provider-events-v1"), route("homes", "neo-homes-provider-events-v1"),
      route("neo-registration", "neo-registration-provider-events-v1"),
    ];
    const channelRoutes = createChannelRouteDirectory(...routes);
    const handlers = createRuntimeWorkerHandlers(db, {
      domainQueueRegistrations: [createNeoRegistrationQueue({
        secret: "test-registration-secret-0123456789abcdef", origin: "http://127.0.0.1:3290", programmes: [],
        routes: new Map(routes.map((entry) => [entry.routeId, entry])), providers: new Map(),
      })],
      whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox",
    } as never);
    const row = (id: string) => db.queryOne<Row>("SELECT * FROM inbox_events WHERE id = $1", [id]);
    const now = "2026-12-25T10:00:00.000Z";

    for (const domain of ["commerce", "homes", "neo-registration"]) {
      const input = { provider: meta, rawBody: statusBody(domain, `wamid.${domain}`), signature: "x", channelRoutes, environment: "test" as const, now };
      const first = await receiveWhatsAppCallback(db, input);
      const redelivered = await receiveWhatsAppCallback(db, input);
      assert.equal(first.event.domain, domain);
      assert.equal(first.duplicate, false);
      assert.equal(redelivered.duplicate, true);
      assert.equal(redelivered.event.id, first.event.id);
      const stored = (await row(first.event.id))!;
      assert.deepEqual([stored.status, stored.attempts, stored.completed_at], ["completed", 0, now]);
      assert.equal(await claimNextInboxEvent(db, "worker", { now: "2099-01-01T00:00:00.000Z" }), undefined);

      // Queue the same stored receipt again and let the real handler settle it.
      await db.execute("UPDATE inbox_events SET status = 'pending', outcome = NULL, result_json = NULL, completed_at = NULL WHERE id = $1", [first.event.id]);
      await runDurableWorkerOnce(db, handlers, { workerId: "worker", now });
      const handled = (await row(first.event.id))!;
      assert.deepEqual([stored.outcome, stored.result_json, stored.completed_at], [handled.outcome, handled.result_json, handled.completed_at]);
    }
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM inbox_events"))?.count, 3);

    // No configured routes: the Commerce default, for a delivery with no supported message too.
    const empty = await receiveWhatsAppCallback(db, {
      provider: { ...meta, parseInboundWebhookBatch: () => [] } as typeof meta,
      rawBody: JSON.stringify({ object: "other" }), signature: "x", now,
    });
    assert.equal((await row(empty.event.id))?.status, "completed");
  } finally {
    await db.close();
  }
});

test("an ignored delivery for an unknown domain or contract stays pending and still dead-letters", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const channelRoutes = createChannelRouteDirectory(route("homes", "neo-homes-provider-events-v2"), route("unknown", "unknown-provider-events-v1"));
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: mockWhatsAppProvider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox",
    } as never);
    for (const domain of ["homes", "unknown"]) {
      const receipt = await receiveWhatsAppCallback(db, { provider: meta, rawBody: statusBody(domain, `wamid.${domain}`), signature: "x", channelRoutes, environment: "test" });
      assert.equal(receipt.event.status, "pending");
      await runDurableWorkerOnce(db, handlers, { workerId: "worker", now: "2099-01-01T00:00:00.000Z" });
      const handled = await db.queryOne<Row>("SELECT * FROM inbox_events WHERE id = $1", [receipt.event.id]);
      assert.equal(handled?.error_type, "PlatformDomainQueueError");
    }
  } finally {
    await db.close();
  }
});
