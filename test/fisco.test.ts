import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import assert from "node:assert/strict";
import test from "node:test";

import { createMerchant, createStore, createUser } from "../src/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/db";
import { createAppServer } from "../src/dev-server";
import type { RuntimeEnv } from "../src/env";
import { createFiscoMerchantSystemAdapter, parseFiscoWebhook } from "../src/fisco";
import {
  configureMerchantSystemConnection,
  createMerchantSystemConnection,
  createMerchantSystemConnectorRegistry,
  type MerchantSystemCapability,
} from "../src/merchant-system-connectors";
import { ingestWhatsAppWebhook, mockWhatsAppProvider } from "../src/whatsapp";

const NOW = "2026-09-02T10:00:00.000Z";
const FRESH_NOW = () => new Date(NOW);
const API_KEY = "test-fisco-api-key";
const WEBHOOK_SECRET = "test-fisco-webhook-secret";
const BUSINESS_ID = "business-neo-commerce";
const ITEM_ID = "item-neo-shirt";

const FISCO_ITEM = {
  id: ITEM_ID,
  SKU: "NEO-SHIRT-1",
  name: "Neo Shirt",
  description: "A sandbox item.",
  price: 10000,
  pricing_currency: "NGN",
  quantity_in_stock: 2,
  category_id: "category-fashion",
  category_name: "Fashion",
  image_url: null,
  visible: true,
};

test("Fisco adapter uses x-api-key and maps the proven item-level inventory response", async () => {
  const requests: Request[] = [];
  const adapter = createFiscoMerchantSystemAdapter({
    apiKey: API_KEY,
    apiBaseUrl: "https://api-dev.usefisco.com/api/v1",
    webhookSecret: WEBHOOK_SECRET,
    now: FRESH_NOW,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json({ total_items: 1, inventory: [FISCO_ITEM] });
    },
  });

  const page = await adapter.catalogue!.listProducts({ externalAccountId: BUSINESS_ID, credentialVersion: "test-v1", providerState: "sandbox" });
  assert.equal(requests[0]?.headers.get("x-api-key"), API_KEY);
  assert.equal(requests[0]?.headers.get("authorization"), null);
  assert.equal(new URL(requests[0]!.url).pathname, "/api/v1/inventory/");
  assert.deepEqual(page, {
    items: [{
      externalProductId: ITEM_ID,
      title: "Neo Shirt",
      description: "A sandbox item.",
      category: "Fashion",
      images: [],
      publicationState: "published",
      observedAt: NOW,
      freshUntil: "2026-09-02T10:05:00.000Z",
      variants: [{
        externalVariantId: ITEM_ID,
        sku: "NEO-SHIRT-1",
        name: "Default",
        attributes: {},
        priceMinor: 10000,
        currency: "NGN",
        stock: 2,
        availability: "available",
        observedAt: NOW,
        freshUntil: "2026-09-02T10:05:00.000Z",
      }],
    }],
    completeSnapshot: true,
  });
});

test("Fisco webhook parser accepts the captured inventory lifecycle shapes", () => {
  const created = parseFiscoWebhook(webhookBody("inventory.created", FISCO_ITEM));
  assert.equal(created.type, "inventory.changed");
  assert.equal(created.product?.variants[0]?.priceMinor, 10000);
  assert.equal(created.product?.variants[0]?.stock, 2);

  const updated = parseFiscoWebhook(webhookBody("inventory.updated", {
    id: ITEM_ID,
    sku: "NEO-SHIRT-1",
    name: "Neo Shirt",
    price: 10000,
    quantity_in_stock: 0,
    category_id: "category-fashion",
    visible: false,
  }));
  assert.equal(updated.product?.publicationState, "hidden");
  assert.equal(updated.product?.variants[0]?.stock, 0);

  const deleted = parseFiscoWebhook(webhookBody("inventory.deleted", { id: ITEM_ID, sku: "NEO-SHIRT-1", name: "Neo Shirt" }));
  assert.equal(deleted.deletedExternalProductId, ITEM_ID);
  assert.equal(deleted.product, undefined);
});

test("Neo Commerce reads Fisco stock and its HTTP webhook route durably applies and deduplicates updates", async () => {
  await withFixture(async (db) => {
    const adapter = createFiscoMerchantSystemAdapter({
      apiKey: API_KEY,
      apiBaseUrl: "https://api-dev.usefisco.com/api/v1",
      webhookSecret: WEBHOOK_SECRET,
      now: () => new Date(),
      fetchImpl: async () => Response.json({ total_items: 1, inventory: [FISCO_ITEM] }),
    });
    const registry = createMerchantSystemConnectorRegistry([adapter]);
    const owner = await createUser(db, { phoneNumber: "+2348099990088", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Neo Commerce", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active" });
    await createStore(db, { merchantId: merchant.id, name: "Neo Commerce", slug: "neo-commerce-fisco", status: "active" });
    const capabilities: MerchantSystemCapability[] = ["catalogue.read", "inventory.read", "webhooks.receive"];
    const connection = await createMerchantSystemConnection(db, registry, {
      actorUserId: owner.id,
      merchantId: merchant.id,
      providerId: "fisco",
      externalAccountId: BUSINESS_ID,
      capabilities,
      credentialVersion: "fisco-sandbox-v1",
      credentialSecretRef: "env:FISCO_API_KEY",
      now: NOW,
    });
    await configureMerchantSystemConnection(db, registry, {
      actorUserId: owner.id,
      connectionId: connection.id,
      status: "connected",
      providerState: "sandbox",
      readsEnabled: true,
      syncEnabled: true,
      writesEnabled: false,
      now: NOW,
    });

    const conversation = await ingestWhatsAppWebhook(db, {
      verifiedEvent: {
        eventId: "neo-fisco-inventory-question",
        providerMessageId: "neo-fisco-inventory-question",
        fromPhoneNumber: owner.phoneNumber,
        messageType: "text",
        body: "How many Neo Shirt do I have left?",
        rawPayload: {},
      },
      provider: mockWhatsAppProvider,
      merchantSystemConnectorRegistry: registry,
    });
    assert.match(conversation.outboundMessage?.body ?? "", /Neo Shirt.*2 available/i);

    const server = createAppServer({ db, env: TEST_ENV, merchantSystemConnectorRegistry: registry });
    try {
      const baseUrl = await listen(server);
      const createdBody = webhookBody("inventory.created", FISCO_ITEM, "evt-created", new Date().toISOString());
      const rejected = await fetch(`${baseUrl}/webhooks/fisco`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-fisco-signature": "0".repeat(64) },
        body: createdBody,
      });
      assert.equal(rejected.status, 401);

      const first = await postWebhook(baseUrl, createdBody);
      assert.equal(first.status, 200);
      assert.equal((await first.json() as { duplicate: boolean }).duplicate, false);
      const duplicate = await postWebhook(baseUrl, createdBody);
      assert.equal(duplicate.status, 200);
      assert.equal((await duplicate.json() as { duplicate: boolean }).duplicate, true);
      await waitUntil(async () => (await db.queryOne<{ status: string }>("SELECT status FROM inbox_events WHERE provider_event_id = $1", ["evt-created"]))?.status === "completed");

      const projected = await db.queryOne<{ title: string; status: string; quantity_available: number }>(
        `SELECT products.title, products.status, product_variants.quantity_available
         FROM merchant_system_product_projections
         JOIN products ON products.id = merchant_system_product_projections.neo_product_id
         JOIN merchant_system_variant_projections ON merchant_system_variant_projections.product_projection_id = merchant_system_product_projections.id
         JOIN product_variants ON product_variants.id = merchant_system_variant_projections.neo_variant_id
         WHERE merchant_system_product_projections.external_product_id = $1`,
        [ITEM_ID],
      );
      assert.deepEqual(projected, { title: "Neo Shirt", status: "published", quantity_available: 2 });

      const deletedBody = webhookBody("inventory.deleted", { id: ITEM_ID, sku: "NEO-SHIRT-1", name: "Neo Shirt" }, "evt-deleted", new Date().toISOString());
      assert.equal((await postWebhook(baseUrl, deletedBody)).status, 200);
      await waitUntil(async () => (await db.queryOne<{ status: string }>("SELECT status FROM inbox_events WHERE provider_event_id = $1", ["evt-deleted"]))?.status === "completed");
      const hidden = await db.queryOne<{ status: string; quantity_available: number }>(
        `SELECT products.status, product_variants.quantity_available
         FROM merchant_system_product_projections
         JOIN products ON products.id = merchant_system_product_projections.neo_product_id
         JOIN merchant_system_variant_projections ON merchant_system_variant_projections.product_projection_id = merchant_system_product_projections.id
         JOIN product_variants ON product_variants.id = merchant_system_variant_projections.neo_variant_id
         WHERE merchant_system_product_projections.external_product_id = $1`,
        [ITEM_ID],
      );
      assert.deepEqual(hidden, { status: "hidden", quantity_available: 0 });
    } finally {
      await close(server);
    }
  });
});

function webhookBody(type: string, data: unknown, eventId = `evt-${type}`, createdAt = NOW): string {
  return JSON.stringify({ id: eventId, type, created_at: createdAt, business_id: BUSINESS_ID, data });
}

async function postWebhook(baseUrl: string, rawBody: string): Promise<Response> {
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex");
  return await fetch(`${baseUrl}/webhooks/fisco`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-fisco-signature": signature },
    body: rawBody,
  });
}

async function withFixture(run: (db: AppDatabase) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await run(db);
  } finally {
    await db.close();
  }
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the Fisco event worker.");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

const TEST_ENV: RuntimeEnv = {
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1:3000",
  DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
  RUN_LIVE_INTEGRATION_TESTS: false,
  MOCK_WHATSAPP_PROVIDER: true,
  MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true,
  MOCK_IDENTITY_PROVIDER: true,
  MOCK_UPLOAD_PROVIDER: true,
  AUTH_SESSION_SECRET: "test-session-secret",
};
