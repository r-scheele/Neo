import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createProduct, createProductVariant, publishProduct, searchPublishedProducts } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser, type MerchantRecord, type StoreRecord, type UserRecord } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import {
  applyMerchantSystemWebhookEvent,
  configureMerchantSystemConnection,
  confirmMerchantSystemOrderCreation,
  confirmMerchantSystemPaymentReminders,
  createMerchantSystemConnection,
  createMerchantSystemConnectorRegistry,
  merchantSystemHealth,
  MerchantSystemAmbiguousWriteError,
  previewMerchantSystemOrderCreation,
  previewMerchantSystemPaymentReminders,
  readMerchantSystemInventory,
  receiveMerchantSystemWebhook,
  reconcileMerchantSystemOrderCreation,
  reconcileMerchantSystemPaymentReminders,
  replayMerchantSystemResult,
  syncMerchantSystemCatalogue,
  type MerchantSystemAdapter,
  type MerchantSystemCapability,
  type MerchantSystemCustomerFact,
  type MerchantSystemInventoryFact,
  type MerchantSystemOrderFact,
  type MerchantSystemProduct,
} from "../src/commerce/merchant-system-connectors";
import { executeMerchantSystemSellerRead } from "../src/commerce/merchant-system-seller-reads";
import { createOrderFromVariant } from "../src/commerce/orders";
import {
  createPrivacyDeletionRequest,
  privacyFulfilmentTasksForRequest,
  recordPrivacyProviderFulfilmentEvidence,
  reviewPrivacyRequest,
} from "../src/shared/privacy";
import { setBuyerNotificationConsent } from "../src/shared/saved-intents";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";
import type { ConversationPlanner } from "../src/shared/commerce-conversation-contracts";

const NOW = "2026-08-31T10:00:00.000Z";
const OBSERVED = "2026-08-31T09:59:00.000Z";
const FRESH_UNTIL = "2026-08-31T10:30:00.000Z";
const ALL_CAPABILITIES: MerchantSystemCapability[] = [
  "catalogue.read",
  "inventory.read",
  "orders.read",
  "sales.read",
  "customers.read",
  "orders.create",
  "payment_reminders.send",
  "webhooks.receive",
  "incremental_sync",
];

type AdapterState = {
  calls: Record<string, number>;
  products: MerchantSystemProduct[];
  orders: MerchantSystemOrderFact[];
  customers: MerchantSystemCustomerFact[];
  createdOrders: Map<string, { externalOrderId: string; orderStatus: string; paymentStatus: string; observedAt: string }>;
  reminders: Map<string, { externalReference: string; status: "accepted" | "delivered"; observedAt: string }>;
  ambiguousOrderOnce: boolean;
  ambiguousReminderOnce: boolean;
  malformedInventory: boolean;
  lastSalesRange?: { from: string; to: string };
};

test("connector registration is capability-specific and a second adapter needs no commerce branch", () => {
  const first = deterministicAdapter("first-system-test", initialState());
  const second = deterministicAdapter("second-system-test", initialState());
  const registry = createMerchantSystemConnectorRegistry([first, second]);

  assert.deepEqual([...registry.keys()], ["first-system-test", "second-system-test"]);
  assert.throws(() => createMerchantSystemConnectorRegistry([first, first]), /Duplicate merchant-system provider/);
  assert.throws(() => createMerchantSystemConnectorRegistry([{
    providerId: "broken",
    adapterVersion: "broken-v1",
    capabilities: ["orders.create"],
  }]), /declares orders.create without its operation/);
});

test("owner scope, disabled state, missing capabilities, and malformed responses fail before unsafe effects", async () => {
  await withFixture(async (db, fixture) => {
    const state = initialState();
    const registry = createMerchantSystemConnectorRegistry([deterministicAdapter("first-system-test", state)]);
    const pending = await createConnection(db, registry, fixture, ALL_CAPABILITIES, false);

    assert.equal((await readMerchantSystemInventory(db, registry, {
      actorUserId: fixture.owner.id,
      merchantId: fixture.merchant.id,
      query: "AirPods",
      now: NOW,
    })).status, "unavailable");
    assert.equal(state.calls.inventory ?? 0, 0);

    const otherOwner = await createUser(db, { phoneNumber: "+2348011111999", roles: ["merchant_owner"] });
    await assert.rejects(() => readMerchantSystemInventory(db, registry, {
      actorUserId: otherOwner.id,
      merchantId: fixture.merchant.id,
      now: NOW,
    }), /current merchant owner/);
    assert.equal(state.calls.inventory ?? 0, 0);

    await configureMerchantSystemConnection(db, registry, {
      actorUserId: fixture.owner.id,
      connectionId: pending.id,
      status: "connected",
      providerState: "test",
      readsEnabled: true,
      syncEnabled: true,
      writesEnabled: true,
      now: NOW,
    });
    state.malformedInventory = true;
    assert.deepEqual(await readMerchantSystemInventory(db, registry, {
      actorUserId: fixture.owner.id,
      merchantId: fixture.merchant.id,
      now: NOW,
    }), { status: "unavailable", code: "provider_response_invalid" });

    const minimalState = initialState();
    const catalogueOnly = deterministicAdapter("catalogue-only", minimalState, ["catalogue.read"]);
    const minimalRegistry = createMerchantSystemConnectorRegistry([catalogueOnly]);
    const secondOwner = await createUser(db, { phoneNumber: "+2348011111888", roles: ["merchant_owner"] });
    const secondMerchant = await createMerchant(db, { ownerUserId: secondOwner.id, businessName: "Second Shop", category: "general", whatsappNumber: secondOwner.phoneNumber });
    await createStore(db, { merchantId: secondMerchant.id, name: "Second Shop", slug: "second-shop" });
    await createConnection(db, minimalRegistry, { owner: secondOwner, merchant: secondMerchant }, ["catalogue.read"], true);
    assert.deepEqual(await readMerchantSystemInventory(db, minimalRegistry, {
      actorUserId: secondOwner.id,
      merchantId: secondMerchant.id,
      now: NOW,
    }), { status: "unsupported", code: "capability_unsupported", capability: "inventory.read" });
    assert.equal(minimalState.calls.inventory ?? 0, 0);
  });
});

test("synchronization converges, discovery uses only fresh offers, and native checkout stays separate", async () => {
  await withFixture(async (db, fixture) => {
    const state = initialState();
    const registry = createMerchantSystemConnectorRegistry([deterministicAdapter("first-system-test", state)]);
    await createConnection(db, registry, fixture, ALL_CAPABILITIES, true);

    assert.deepEqual(await syncMerchantSystemCatalogue(db, registry, {
      actorUserId: fixture.owner.id,
      merchantId: fixture.merchant.id,
      now: NOW,
    }), { status: "ok", value: { products: 3, variants: 3, completeSnapshot: true } });
    await syncMerchantSystemCatalogue(db, registry, { actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, now: NOW });

    const projectionCounts = await db.queryOne<{ products: number; variants: number }>(
      `SELECT
        (SELECT COUNT(*) FROM merchant_system_product_projections) AS products,
        (SELECT COUNT(*) FROM merchant_system_variant_projections) AS variants`,
    );
    assert.deepEqual(projectionCounts, { products: 3, variants: 3 });
    const airpods = await searchPublishedProducts(db, "AirPods", 3, NOW);
    assert.equal(airpods.length, 1);
    assert.equal(airpods[0]?.availableForSale, 4);
    assert.equal((await searchPublishedProducts(db, "AirPods", 3, "2026-08-31T11:00:00.000Z")).length, 0);

    await assert.rejects(() => createOrderFromVariant(db, {
      buyerId: fixture.buyer.id,
      merchantId: fixture.merchant.id,
      storeId: fixture.store.id,
      productVariantId: airpods[0]!.variant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: fixture.buyer.id },
    }), /owned by a connected merchant system/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);

    const nativeProduct = await createProduct(db, { storeId: fixture.store.id, title: "Native Kettle", category: "home", basePrice: 20_000_00 });
    const nativeVariant = await createProductVariant(db, { productId: nativeProduct.id, sku: "NATIVE-KETTLE", name: "Default", price: 20_000_00, initialStock: 2 });
    await publishProduct(db, nativeProduct.id);
    const nativeOrder = await createOrderFromVariant(db, {
      buyerId: fixture.buyer.id,
      merchantId: fixture.merchant.id,
      storeId: fixture.store.id,
      productVariantId: nativeVariant.id,
      quantity: 1,
      actor: { actorType: "user", actorId: fixture.buyer.id },
    });
    assert.equal(nativeOrder.status, "awaiting_payment");

    state.products[0] = staleProduct(state.products[0]!);
    await syncMerchantSystemCatalogue(db, registry, { actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, now: NOW });
    assert.equal((await searchPublishedProducts(db, "AirPods", 3, NOW)).length, 0);
    assert.equal((await searchPublishedProducts(db, "Native Kettle", 3, "2026-08-31T11:00:00.000Z")).length, 1);
  });
});

test("authenticated seller questions use the registered catalogue, order, and attention reads with freshness", async () => {
  await withFixture(async (db, fixture) => {
    const state = initialState();
    const registry = createMerchantSystemConnectorRegistry([deterministicAdapter("first-system-test", state)]);
    await createConnection(db, registry, fixture, ALL_CAPABILITIES, true);

    const inventory = await executeMerchantSystemSellerRead(db, registry, { actorUserId: fixture.owner.id, message: "How many AirPods do I have left?", now: NOW });
    assert.equal(inventory.status, "ok");
    if (inventory.status === "ok") {
      assert.equal(inventory.value.sellerProductContext?.catalogue?.providerGrounded, true);
      assert.equal(inventory.value.sellerProductContext?.catalogue?.items[0]?.availableForSale, 4);
      assert.equal(inventory.value.sellerProductContext?.catalogue?.items[0]?.providerSource?.freshUntil, FRESH_UNTIL);
      assert.equal(inventory.value.executed[0], "list_seller_catalogue");
    }

    const sales = await executeMerchantSystemSellerRead(db, registry, { actorUserId: fixture.owner.id, message: "What did I sell today?", now: NOW });
    assert.equal(sales.status, "ok");
    if (sales.status === "ok") {
      assert.equal(sales.value.sellerOrderContext?.list?.salesSummary?.gross, 12_500_00);
      assert.equal(sales.value.sellerOrderContext?.list?.salesSummary?.providerSource.providerId, "first-system-test");
    }
    assert.deepEqual(state.lastSalesRange, { from: "2026-08-31T00:00:00.000+01:00", to: "2026-08-31T23:59:59.999+01:00" });

    const unpaid = await executeMerchantSystemSellerRead(db, registry, { actorUserId: fixture.owner.id, message: "Show me unpaid orders.", now: NOW });
    assert.equal(unpaid.status, "ok");
    if (unpaid.status === "ok") {
      assert.equal(unpaid.value.sellerOrderContext?.list?.orders.length, 1);
      assert.equal(unpaid.value.sellerOrderContext?.list?.orders[0]?.paymentStatus, "unpaid");
    }

    const low = await executeMerchantSystemSellerRead(db, registry, { actorUserId: fixture.owner.id, message: "Which products are running low?", now: NOW });
    assert.equal(low.status, "ok");
    if (low.status === "ok") {
      assert.equal(low.value.sellerAttentionContext?.items.length, 1);
      assert.equal(low.value.sellerAttentionContext?.items[0]?.providerSource?.externalEntityId, "variant-charger");
      assert.equal(low.value.executed[0], "get_seller_attention_summary");
    }

    const callsBeforeReplay = { ...state.calls };
    const replay = replayMerchantSystemResult(unpaid);
    assert.deepEqual(replay.effects, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
    assert.deepEqual(state.calls, callsBeforeReplay);
  });
});

test("the WhatsApp facade routes all four seller questions through one provider-neutral registry hook", async () => {
  await withFixture(async (db, fixture) => {
    const state = initialState();
    refreshState(state);
    const registry = createMerchantSystemConnectorRegistry([deterministicAdapter("first-system-test", state)]);
    await createConnection(db, registry, fixture, ALL_CAPABILITIES, true);
    const ask = async (id: string, body: string, conversationPlanner?: ConversationPlanner) => await ingestWhatsAppWebhook(db, {
      verifiedEvent: inbound(id, fixture.owner.phoneNumber, body),
      conversationPlanner,
      provider: mockWhatsAppProvider,
      merchantSystemConnectorRegistry: registry,
    });

    // An exact shop question from the owner needs no model, even in a new chat with no shop task open.
    const first = await ask("merchant-read-first", "Show me unpaid orders.", { name: "must not run", plan: () => assert.fail("the planner was called") });
    assert.match(first.outboundMessage?.body ?? "", /order-unpaid-1.*Classic Shirt/i);
    const inventory = await ask("merchant-read-inventory", "How many AirPods do I have left?");
    assert.match(inventory.outboundMessage?.body ?? "", /AirPods Pro.*4 available/i);
    const sales = await ask("merchant-read-sales", "What did I sell today?");
    assert.match(sales.outboundMessage?.body ?? "", /2 orders.*₦12,500 gross/i);
    const unpaid = await ask("merchant-read-unpaid", "Show me unpaid orders.");
    assert.match(unpaid.outboundMessage?.body ?? "", /order-unpaid-1.*Classic Shirt/i);
    const low = await ask("merchant-read-low", "Which products are running low?");
    assert.match(low.outboundMessage?.body ?? "", /1 current item needs attention/i);
    assert.match(JSON.stringify(low.outboundMessage?.rawPayload), /Low stock: USB C/);
    assert.match(JSON.stringify(low.outboundMessage?.rawPayload), /2 available in first-system-test/i);
  });
});

test("provider order creation is exact-confirmed, once-only, revalidated, and reconciled after ambiguity", async () => {
  await withFixture(async (db, fixture) => {
    const state = initialState();
    const registry = createMerchantSystemConnectorRegistry([deterministicAdapter("first-system-test", state)]);
    await createConnection(db, registry, fixture, ALL_CAPABILITIES, true);

    const preview = await previewMerchantSystemOrderCreation(db, registry, {
      actorUserId: fixture.owner.id,
      merchantId: fixture.merchant.id,
      customerQuery: "John",
      productQuery: "black shirt",
      quantity: 2,
      now: NOW,
    });
    assert.equal(preview.status, "ok");
    if (preview.status !== "ok") return;
    assert.equal(preview.value.totalMinor, 30_000_00);
    assert.equal((await confirmMerchantSystemOrderCreation(db, registry, {
      actorUserId: fixture.owner.id,
      actionId: preview.value.actionId,
      confirmationDigest: "0".repeat(64),
      now: NOW,
    })).status, "unavailable");
    assert.equal(state.calls.createOrder ?? 0, 0);

    const [first, duplicate] = await Promise.all([
      confirmMerchantSystemOrderCreation(db, registry, { actorUserId: fixture.owner.id, actionId: preview.value.actionId, confirmationDigest: preview.value.confirmationDigest, now: NOW }),
      confirmMerchantSystemOrderCreation(db, registry, { actorUserId: fixture.owner.id, actionId: preview.value.actionId, confirmationDigest: preview.value.confirmationDigest, now: NOW }),
    ]);
    assert.equal(first.status, "ok");
    assert.equal(duplicate.status, "ok");
    assert.equal(state.calls.createOrder, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchant_system_action_deliveries WHERE state = 'completed'"))?.count, 1);

    const stalePreview = await previewMerchantSystemOrderCreation(db, registry, {
      actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, customerQuery: "John", productQuery: "black shirt", quantity: 2, now: NOW,
    });
    assert.equal(stalePreview.status, "ok");
    state.products[1]!.variants[0]!.stock = 1;
    if (stalePreview.status === "ok") {
      assert.deepEqual(await confirmMerchantSystemOrderCreation(db, registry, {
        actorUserId: fixture.owner.id, actionId: stalePreview.value.actionId, confirmationDigest: stalePreview.value.confirmationDigest, now: NOW,
      }), { status: "unavailable", code: "provider_facts_changed" });
    }
    assert.equal(state.calls.createOrder, 1);

    state.products[1]!.variants[0]!.stock = 10;
    const ambiguousPreview = await previewMerchantSystemOrderCreation(db, registry, {
      actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, customerQuery: "John", productQuery: "black shirt", quantity: 1, now: NOW,
    });
    assert.equal(ambiguousPreview.status, "ok");
    state.ambiguousOrderOnce = true;
    if (ambiguousPreview.status === "ok") {
      const ambiguous = await confirmMerchantSystemOrderCreation(db, registry, {
        actorUserId: fixture.owner.id, actionId: ambiguousPreview.value.actionId, confirmationDigest: ambiguousPreview.value.confirmationDigest, now: NOW,
      });
      assert.deepEqual(ambiguous, { status: "ok", value: { actionId: ambiguousPreview.value.actionId, state: "reconciling", replayed: false } });
      const reconciled = await reconcileMerchantSystemOrderCreation(db, registry, { actorUserId: fixture.owner.id, actionId: ambiguousPreview.value.actionId, now: NOW });
      assert.equal(reconciled.status, "ok");
      if (reconciled.status === "ok") assert.equal(reconciled.value.state, "completed");
    }
    assert.equal(state.calls.createOrder, 2);
  });
});

test("payment reminders require consent and exact confirmation, enforce frequency, and reconcile unknown outcomes", async () => {
  await withFixture(async (db, fixture) => {
    const state = initialState(fixture.buyer.phoneNumber);
    const registry = createMerchantSystemConnectorRegistry([deterministicAdapter("first-system-test", state)]);
    await createConnection(db, registry, fixture, ALL_CAPABILITIES, true);

    const withoutConsent = await previewMerchantSystemPaymentReminders(db, registry, { actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, now: NOW });
    assert.equal(withoutConsent.status, "ok");
    if (withoutConsent.status === "ok") assert.equal(withoutConsent.value.recipients.length, 0);

    await setBuyerNotificationConsent(db, {
      buyerId: fixture.buyer.id,
      purpose: "checkout_reminder",
      granted: true,
      templateName: "neo_checkout_reminder_v1",
      templateVersion: "1",
      now: NOW,
    });
    const preview = await previewMerchantSystemPaymentReminders(db, registry, { actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, now: NOW });
    assert.equal(preview.status, "ok");
    if (preview.status !== "ok") return;
    assert.equal(preview.value.recipients.length, 1);
    assert.equal((await confirmMerchantSystemPaymentReminders(db, registry, {
      actorUserId: fixture.owner.id, actionId: preview.value.actionId, confirmationDigest: "wrong", now: NOW,
    })).status, "unavailable");
    assert.equal(state.calls.sendReminder ?? 0, 0);

    state.ambiguousReminderOnce = true;
    const confirmed = await confirmMerchantSystemPaymentReminders(db, registry, {
      actorUserId: fixture.owner.id, actionId: preview.value.actionId, confirmationDigest: preview.value.confirmationDigest, now: NOW,
    });
    assert.equal(confirmed.status, "ok");
    if (confirmed.status === "ok") assert.equal(confirmed.value.reconciling, 1);
    assert.equal(state.calls.sendReminder, 1);
    const reconciled = await reconcileMerchantSystemPaymentReminders(db, registry, { actorUserId: fixture.owner.id, actionId: preview.value.actionId, now: NOW });
    assert.equal(reconciled.status, "ok");
    if (reconciled.status === "ok") assert.deepEqual({ completed: reconciled.value.completed, reconciling: reconciled.value.reconciling }, { completed: 1, reconciling: 0 });

    const replay = await confirmMerchantSystemPaymentReminders(db, registry, {
      actorUserId: fixture.owner.id, actionId: preview.value.actionId, confirmationDigest: preview.value.confirmationDigest, now: NOW,
    });
    assert.equal(replay.status, "ok");
    assert.equal(state.calls.sendReminder, 1);
    const frequencyBlocked = await previewMerchantSystemPaymentReminders(db, registry, { actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, now: NOW });
    assert.equal(frequencyBlocked.status, "ok");
    if (frequencyBlocked.status === "ok") assert.equal(frequencyBlocked.value.recipients.length, 0);
  });
});

test("signed webhook receipt deduplicates and health, audit, replay, and errors expose no credential", async () => {
  await withFixture(async (db, fixture) => {
    const state = initialState();
    const registry = createMerchantSystemConnectorRegistry([deterministicAdapter("first-system-test", state)]);
    const connection = await createConnection(db, registry, fixture, ALL_CAPABILITIES, true);
    const event = JSON.stringify({
      eventId: "evt-1",
      externalAccountId: "account-1",
      occurredAt: NOW,
      type: "order.changed",
      order: state.orders[0],
    });
    assert.deepEqual(await receiveMerchantSystemWebhook(db, registry, { providerId: "first-system-test", rawBody: event, signature: "wrong", now: NOW }), {
      status: "unavailable", code: "webhook_signature_or_payload_invalid",
    });
    const received = await receiveMerchantSystemWebhook(db, registry, { providerId: "first-system-test", rawBody: event, signature: "valid-signature", now: NOW });
    assert.equal(received.status, "ok");
    const duplicate = await receiveMerchantSystemWebhook(db, registry, { providerId: "first-system-test", rawBody: event, signature: "valid-signature", now: NOW });
    assert.equal(duplicate.status, "ok");
    if (received.status === "ok" && duplicate.status === "ok") {
      assert.equal(duplicate.value.duplicate, true);
      assert.deepEqual(await applyMerchantSystemWebhookEvent(db, registry, { inboxEventId: received.value.inboxEventId, now: NOW }), {
        status: "ok", value: { applied: true, duplicate: false },
      });
      assert.deepEqual(await applyMerchantSystemWebhookEvent(db, registry, { inboxEventId: received.value.inboxEventId, now: NOW }), {
        status: "ok", value: { applied: false, duplicate: true },
      });
    }
    const health = await merchantSystemHealth(db);
    const audits = await auditLogsForEntity(db, "merchant_system_connection", connection.id);
    const publicEvidence = JSON.stringify({ health, audits, error: await readMerchantSystemInventory(db, new Map(), { actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, now: NOW }) });
    assert.doesNotMatch(publicEvidence, /vault:merchant|account-1|credential-secret-value/i);
    assert.match(publicEvidence, /first-system-test/);
    assert.deepEqual(replayMerchantSystemResult({ health }).effects, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
  });
});

test("privacy completion blocks on merchant-system evidence, then revokes and scrubs the connection", async () => {
  await withFixture(async (db, fixture) => {
    const state = initialState();
    const registry = createMerchantSystemConnectorRegistry([deterministicAdapter("first-system-test", state)]);
    const connection = await createConnection(db, registry, fixture, ALL_CAPABILITIES, true);
    await syncMerchantSystemCatalogue(db, registry, { actorUserId: fixture.owner.id, merchantId: fixture.merchant.id, now: NOW });
    const opened = await createPrivacyDeletionRequest(db, { userId: fixture.owner.id, phoneNumber: fixture.owner.phoneNumber });
    const admin = await createUser(db, { phoneNumber: "+2348011111777", roles: ["super_admin"] });
    const uploadStorage = {
      async get() { throw new Error("No private upload exists."); },
      async put() {},
      async remove() {},
    };
    const blocked = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Provider evidence pending.",
      executionEnabled: true,
      uploadStorage,
      now: NOW,
    });
    assert.equal(blocked.status, "fulfilment_blocked");
    const task = (await privacyFulfilmentTasksForRequest(db, opened.request.id))
      .find((candidate) => candidate.category === "provider_records" && candidate.provider === "first-system-test");
    assert.equal(task?.reasonCode, "provider_evidence_required");
    await recordPrivacyProviderFulfilmentEvidence(db, {
      actor: { actorType: "admin", actorId: admin.id },
      taskId: task!.id,
      outcome: "deleted",
      providerReference: "reviewed-deletion-1",
      notes: "Reviewed provider deletion evidence.",
      now: NOW,
    });
    const completed = await reviewPrivacyRequest(db, {
      actor: { actorType: "admin", actorId: admin.id },
      requestId: opened.request.id,
      status: "completed",
      notes: "Provider evidence reviewed.",
      executionEnabled: true,
      uploadStorage,
      now: NOW,
    });
    assert.equal(completed.status, "completed", JSON.stringify(await privacyFulfilmentTasksForRequest(db, opened.request.id)));
    const scrubbed = await db.queryOne<{
      status: string;
      provider_state: string;
      credential_secret_ref: string | null;
      external_account_id: string;
    }>("SELECT status, provider_state, credential_secret_ref, external_account_id FROM merchant_system_connections WHERE id = $1", [connection.id]);
    assert.deepEqual(scrubbed, {
      status: "revoked",
      provider_state: "disabled",
      credential_secret_ref: null,
      external_account_id: `deleted:${connection.id}`,
    });
    assert.deepEqual(await db.queryOne<{ products: number; variants: number }>(
      `SELECT (SELECT COUNT(*) FROM merchant_system_product_projections) AS products,
              (SELECT COUNT(*) FROM merchant_system_variant_projections) AS variants`,
    ), { products: 0, variants: 0 });
    assert.equal((await searchPublishedProducts(db, "AirPods")).length, 0);
  });
});

function deterministicAdapter(
  providerId: string,
  state: AdapterState,
  capabilities: MerchantSystemCapability[] = ALL_CAPABILITIES,
): MerchantSystemAdapter {
  const count = (operation: string) => { state.calls[operation] = (state.calls[operation] ?? 0) + 1; };
  const inventoryFacts = (): MerchantSystemInventoryFact[] => state.products.flatMap((product) => product.variants.map((variant) => ({
    externalProductId: product.externalProductId,
    externalVariantId: variant.externalVariantId,
    productTitle: product.title,
    variantName: variant.name,
    priceMinor: variant.priceMinor,
    currency: variant.currency,
    stock: variant.stock,
    availability: variant.availability,
    observedAt: variant.observedAt,
    freshUntil: variant.freshUntil,
  })));
  return {
    providerId,
    adapterVersion: `${providerId}-v1`,
    capabilities,
    ...(capabilities.includes("catalogue.read") || capabilities.includes("incremental_sync") ? { catalogue: {
      async listProducts(_context, cursor) {
        count("listProducts");
        if (cursor) return { items: [], completeSnapshot: true };
        return { items: structuredClone(state.products), completeSnapshot: true };
      },
      async getVariant(_context, externalVariantId) {
        count("getVariant");
        return inventoryFacts().find((fact) => fact.externalVariantId === externalVariantId);
      },
    } } : {}),
    ...(capabilities.includes("inventory.read") ? { inventory: {
      async readInventory(_context, input) {
        count("inventory");
        if (state.malformedInventory) return [{ ...inventoryFacts()[0]!, currency: "USD" }];
        const query = input.query?.toLowerCase();
        return inventoryFacts().filter((fact) =>
          (!query || `${fact.productTitle} ${fact.variantName}`.toLowerCase().includes(query))
          && (!input.externalVariantIds || input.externalVariantIds.includes(fact.externalVariantId))
          && (input.lowStockAtOrBelow === undefined || fact.stock <= input.lowStockAtOrBelow));
      },
    } } : {}),
    ...(capabilities.includes("orders.read") || capabilities.includes("orders.create") ? { orders: {
      async listOrders(_context, input) {
        count("listOrders");
        return structuredClone(state.orders.filter((order) => !input.paymentStatus || order.paymentStatus === input.paymentStatus));
      },
      async createOrder(_context, input) {
        count("createOrder");
        const existing = state.createdOrders.get(input.idempotencyKey);
        if (existing) return existing;
        const created = { externalOrderId: `created-${state.createdOrders.size + 1}`, orderStatus: "created", paymentStatus: "unpaid", observedAt: NOW };
        state.createdOrders.set(input.idempotencyKey, created);
        if (state.ambiguousOrderOnce) {
          state.ambiguousOrderOnce = false;
          throw new MerchantSystemAmbiguousWriteError();
        }
        return created;
      },
      async lookupOrderByIdempotencyKey(_context, idempotencyKey) {
        count("lookupOrder");
        return state.createdOrders.get(idempotencyKey);
      },
    } } : {}),
    ...(capabilities.includes("sales.read") ? { sales: {
      async readSales(_context, range) {
        count("sales");
        state.lastSalesRange = range;
        return {
          orderCount: 2,
          itemCount: 3,
          grossMinor: 12_500_00,
          currency: "NGN",
          ...range,
          observedAt: state.products[0]!.observedAt,
          freshUntil: state.products[0]!.freshUntil,
        };
      },
    } } : {}),
    ...(capabilities.includes("customers.read") ? { customers: {
      async listCustomers(_context, input) {
        count("customers");
        const query = input.query?.toLowerCase();
        return structuredClone(state.customers.filter((customer) => !query || customer.displayName.toLowerCase().includes(query)));
      },
    } } : {}),
    ...(capabilities.includes("payment_reminders.send") ? { paymentReminders: {
      async sendPaymentReminder(_context, input) {
        count("sendReminder");
        const existing = state.reminders.get(input.idempotencyKey);
        if (existing) return existing;
        const sent = { externalReference: `reminder-${state.reminders.size + 1}`, status: "accepted" as const, observedAt: NOW };
        state.reminders.set(input.idempotencyKey, sent);
        if (state.ambiguousReminderOnce) {
          state.ambiguousReminderOnce = false;
          throw new MerchantSystemAmbiguousWriteError();
        }
        return sent;
      },
      async lookupPaymentReminder(_context, idempotencyKey) {
        count("lookupReminder");
        return state.reminders.get(idempotencyKey);
      },
    } } : {}),
    ...(capabilities.includes("webhooks.receive") ? { webhooks: {
      verifyAndParse(rawBody, signature) {
        count("webhookParse");
        if (signature !== "valid-signature") throw new Error("invalid signature");
        return JSON.parse(rawBody);
      },
    } } : {}),
  };
}

function initialState(customerPhone = "+2348099990001"): AdapterState {
  const products: MerchantSystemProduct[] = [
    product("product-airpods", "AirPods Pro", "variant-airpods", "White", 250_000_00, 4),
    product("product-shirt", "Classic Shirt", "variant-shirt-black", "Black", 15_000_00, 10),
    product("product-charger", "USB Charger", "variant-charger", "Default", 8_000_00, 2),
  ];
  return {
    calls: {},
    products,
    orders: [{
      externalOrderId: "order-unpaid-1",
      externalCustomerId: "customer-john",
      customerName: "John",
      orderStatus: "open",
      paymentStatus: "unpaid",
      totalMinor: 30_000_00,
      currency: "NGN",
      items: [{ externalVariantId: "variant-shirt-black", title: "Classic Shirt - Black", quantity: 2, priceMinor: 15_000_00 }],
      createdAt: "2026-08-31T08:00:00.000Z",
      observedAt: OBSERVED,
      freshUntil: FRESH_UNTIL,
    }],
    customers: [{ externalCustomerId: "customer-john", displayName: "John", phoneNumber: customerPhone, observedAt: OBSERVED, freshUntil: FRESH_UNTIL }],
    createdOrders: new Map(),
    reminders: new Map(),
    ambiguousOrderOnce: false,
    ambiguousReminderOnce: false,
    malformedInventory: false,
  };
}

function product(externalProductId: string, title: string, externalVariantId: string, name: string, priceMinor: number, stock: number): MerchantSystemProduct {
  return {
    externalProductId,
    title,
    category: "general",
    images: [`https://cdn.example.com/${externalProductId}.jpg`],
    publicationState: "published",
    observedAt: OBSERVED,
    freshUntil: FRESH_UNTIL,
    variants: [{
      externalVariantId,
      name,
      attributes: name === "Default" ? {} : { option: name.toLowerCase() },
      priceMinor,
      currency: "NGN",
      stock,
      availability: "available",
      observedAt: OBSERVED,
      freshUntil: FRESH_UNTIL,
    }],
  };
}

function staleProduct(value: MerchantSystemProduct): MerchantSystemProduct {
  return {
    ...value,
    observedAt: "2026-08-30T09:00:00.000Z",
    freshUntil: "2026-08-30T10:00:00.000Z",
    variants: value.variants.map((variant) => ({ ...variant, observedAt: "2026-08-30T09:00:00.000Z", freshUntil: "2026-08-30T10:00:00.000Z" })),
  };
}

function refreshState(state: AdapterState): void {
  const observedAt = new Date(Date.now() - 60_000).toISOString();
  const freshUntil = new Date(Date.now() + 30 * 60_000).toISOString();
  for (const productFact of state.products) {
    productFact.observedAt = observedAt;
    productFact.freshUntil = freshUntil;
    for (const variant of productFact.variants) {
      variant.observedAt = observedAt;
      variant.freshUntil = freshUntil;
    }
  }
  for (const order of state.orders) {
    order.observedAt = observedAt;
    order.freshUntil = freshUntil;
  }
  for (const customer of state.customers) {
    customer.observedAt = observedAt;
    customer.freshUntil = freshUntil;
  }
}

function inbound(id: string, fromPhoneNumber: string, body: string): WhatsAppInboundWebhookEvent {
  return { eventId: id, providerMessageId: id, fromPhoneNumber, messageType: "text", body, rawPayload: { id, body } };
}

type Fixture = {
  owner: UserRecord;
  buyer: UserRecord;
  merchant: MerchantRecord;
  store: StoreRecord;
};

async function createConnection(
  db: AppDatabase,
  registry: ReturnType<typeof createMerchantSystemConnectorRegistry>,
  fixture: Pick<Fixture, "owner" | "merchant">,
  capabilities: MerchantSystemCapability[],
  enable: boolean,
) {
  const connection = await createMerchantSystemConnection(db, registry, {
    actorUserId: fixture.owner.id,
    merchantId: fixture.merchant.id,
    providerId: [...registry.keys()][0]!,
    externalAccountId: fixture.merchant.businessName === "Second Shop" ? "account-2" : "account-1",
    capabilities,
    credentialVersion: "test-credential-v1",
    credentialSecretRef: "vault:merchant/provider/credential-v1",
    now: NOW,
  });
  return enable ? await configureMerchantSystemConnection(db, registry, {
    actorUserId: fixture.owner.id,
    connectionId: connection.id,
    status: "connected",
    providerState: "test",
    readsEnabled: true,
    syncEnabled: capabilities.includes("catalogue.read"),
    writesEnabled: capabilities.some((capability) => capability === "orders.create" || capability === "payment_reminders.send"),
    now: NOW,
  }) : connection;
}

async function withFixture(run: (db: AppDatabase, fixture: Fixture) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348099990000", roles: ["merchant_owner"] });
    const buyer = await createUser(db, { phoneNumber: "+2348099990001", roles: ["buyer"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Connector Shop", category: "general", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Connector Shop", slug: "connector-shop", status: "active" });
    await run(db, { owner, buyer, merchant, store });
  } finally {
    await db.close();
  }
}
