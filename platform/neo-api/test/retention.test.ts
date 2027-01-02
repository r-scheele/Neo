import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct, searchPublishedProducts } from "../src/commerce/catalog";
import { getReorderCandidate, createReorderCart, requestOrderSupportSubject, resolveBuyerOrderFromText, supportSubjectsForCase, type BuyerOrderSummary } from "../src/commerce/buyer-retention";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError, claimNextOutboxCommand, completeOutboxCommand, failOutboxCommand } from "../src/shared/durable-queue";
import { createOrderFromVariant } from "../src/commerce/orders";
import { createPrivacyDeletionRequest, reviewPrivacyRequest } from "../src/shared/privacy";
import { rankPersonalisedDiscovery } from "../src/shared/retention-personalization";
import { retentionMetrics } from "../src/shared/retention-metrics";
import { queueDueRetentionAlert, scheduleRetentionAlert } from "../src/shared/retention-notifications";
import { saveBuyerIntent, setBuyerNotificationConsent } from "../src/shared/saved-intents";
import { getSellerAttentionSummary } from "../src/commerce/seller-attention";
import { assignSupportCase, resumeSupportCase } from "../src/shared/support";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { type WhatsAppInboundWebhookEvent } from "../src/shared/whatsapp-contracts";

test("reorder revalidates price and availability and creates only one active cart", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const order = await qualifiedOrder(db, fixture);
    const initialCounts = await commerceCounts(db);
    const candidate = await getReorderCandidate(db, { buyerId: fixture.buyerId });
    assert.equal(candidate.resolution, "selected");
    assert.equal(candidate.order?.orderId, order.id);
    assert.equal(candidate.requiresBuyerChoice, false);

    await db.execute("UPDATE product_variants SET price = price + 5000, updated_at = $1 WHERE id = $2", [new Date().toISOString(), fixture.variantId]);
    const changed = await getReorderCandidate(db, { buyerId: fixture.buyerId, orderId: order.id });
    assert.equal(changed.items[0]?.priceChanged, true);
    await assert.rejects(
      createReorderCart(db, { buyerId: fixture.buyerId, orderId: order.id, candidateToken: changed.candidateToken! }),
      /price changes must be explicitly accepted/i,
    );
    const created = await createReorderCart(db, {
      buyerId: fixture.buyerId,
      orderId: order.id,
      candidateToken: changed.candidateToken!,
      acceptPriceChanges: true,
    });
    const replay = await createReorderCart(db, {
      buyerId: fixture.buyerId,
      orderId: order.id,
      candidateToken: changed.candidateToken!,
      acceptPriceChanges: true,
    });
    assert.equal(created.cart.id, replay.cart.id);
    assert.equal(replay.replayed, true);
    assert.deepEqual(await commerceCounts(db), { orders: initialCounts.orders, payments: initialCounts.payments, carts: initialCounts.carts + 1 });
    const metrics = await retentionMetrics(db, new Date("2026-08-16T00:00:00.000Z"));
    assert.deepEqual(metrics.reorderFunnel, { cartsCreated: 1, ordersCreated: 0, qualifiedPurchases: 0 });
    assert.deepEqual(metrics.secondQualifiedPurchase.day30, { numerator: 0, denominator: 1, rate: 0 });
  });
});

test("buyer order lookup resolves a unique item and asks for a choice when item names overlap", () => {
  const order = (orderNumber: string, title: string, createdAt: string): BuyerOrderSummary => ({
    orderId: orderNumber,
    orderNumber,
    merchantId: "merchant-1",
    storeId: "store-1",
    merchantName: "Test Store",
    status: "payment_pending",
    total: 10_000,
    currency: "NGN",
    itemTitles: [title],
    itemCount: 1,
    createdAt,
    updatedAt: createdAt,
  });
  const orders = [
    order("NEO-20260722-WIG002", "Lagos glow wig", "2026-07-22T12:00:00.000Z"),
    order("NEO-20260721-BAG001", "Brown leather bag", "2026-07-21T12:00:00.000Z"),
  ];

  const selected = resolveBuyerOrderFromText(orders, "Where is my Lagos glow wig?");
  assert.equal(selected.status, "selected");
  assert.equal(selected.status === "selected" ? selected.order.orderNumber : undefined, "NEO-20260722-WIG002");
  assert.equal(resolveBuyerOrderFromText([...orders, order("NEO-20260720-WIG000", "Lagos curly wig", "2026-07-20T12:00:00.000Z")], "Track my Lagos wig").status, "ambiguous");
  assert.equal(resolveBuyerOrderFromText(orders, "Track my air fryer").status, "none");
});

test("partial reorder requires explicit exclusions and never silently drops an unavailable item", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const order = await qualifiedOrder(db, fixture);
    const secondProduct = await createProduct(db, { storeId: fixture.storeId, title: "Unavailable Bag", category: "fashion", basePrice: 20000 });
    const secondVariant = await createProductVariant(db, { productId: secondProduct.id, sku: `bag-${crypto.randomUUID()}`, name: "Default", price: 20000, initialStock: 1 });
    await publishProduct(db, secondProduct.id);
    await db.execute(
      `INSERT INTO order_items (id, order_id, product_id, product_variant_id, title_snapshot, price_snapshot, quantity, image_snapshot, return_eligible, created_at)
       VALUES ($1, $2, $3, $4, 'Unavailable Bag', 20000, 1, NULL, 1, $5)`,
      [crypto.randomUUID(), order.id, secondProduct.id, secondVariant.id, new Date().toISOString()],
    );
    await db.execute("UPDATE product_variants SET status = 'out_of_stock', quantity_available = 0 WHERE id = $1", [secondVariant.id]);
    const candidate = await getReorderCandidate(db, { buyerId: fixture.buyerId, orderId: order.id });
    const unavailable = candidate.items.find((item) => item.productVariantId === secondVariant.id)!;
    assert.ok(unavailable.blockers.includes("variant_inactive"));
    await assert.rejects(
      createReorderCart(db, { buyerId: fixture.buyerId, orderId: order.id, candidateToken: candidate.candidateToken! }),
      /must be explicitly excluded/i,
    );
    const created = await createReorderCart(db, {
      buyerId: fixture.buyerId,
      orderId: order.id,
      candidateToken: candidate.candidateToken!,
      excludedOrderItemIds: [unavailable.orderItemId],
    });
    assert.equal(created.cart.items.length, 1);
  });
});

test("post-purchase operation requests are order-bound, idempotent, multi-subject, and never contact a courier", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const order = await qualifiedOrder(db, fixture);
    const sessionId = `retention-session-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    await db.execute(
      `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status)
       VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'track_order', 'post_purchase', NULL, $4, $5, $6, 1, 1, 'active')`,
      [sessionId, fixture.buyerId, fixture.buyerPhone, now, now, `whatsapp:${fixture.buyerPhone}`],
    );
    const first = await requestOrderSupportSubject(db, {
      chatSessionId: sessionId,
      buyerId: fixture.buyerId,
      orderId: order.id,
      requestType: "change_address",
      idempotencyKey: `address:${order.id}`,
    });
    const duplicate = await requestOrderSupportSubject(db, {
      chatSessionId: sessionId,
      buyerId: fixture.buyerId,
      orderId: order.id,
      requestType: "change_address",
      idempotencyKey: `address:${order.id}:retry`,
    });
    const second = await requestOrderSupportSubject(db, {
      chatSessionId: sessionId,
      buyerId: fixture.buyerId,
      orderId: order.id,
      requestType: "reschedule_delivery",
      idempotencyKey: `reschedule:${order.id}`,
    });
    assert.equal(first.courierContacted, false);
    assert.equal(duplicate.duplicate, true);
    assert.equal(second.supportCase.id, first.supportCase.id);
    assert.equal(first.supportCase.automationScope, "subject");
    assert.equal((await supportSubjectsForCase(db, first.supportCase.id)).length, 2);
    assert.equal((await db.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = $1", [sessionId]))?.automation_status, "active");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type IN ('logistics_quote', 'logistics_book')"))?.count, 0);
    const admin = await createUser(db, { phoneNumber: uniquePhone("9"), roles: ["ops_admin"] });
    await assignSupportCase(db, { supportCaseId: first.supportCase.id, adminUserId: admin.id, actor: { actorType: "admin", actorId: admin.id } });
    await resumeSupportCase(db, { supportCaseId: first.supportCase.id, adminUserId: admin.id, actor: { actorType: "admin", actorId: admin.id }, notes: "Buyer request reviewed without courier mutation." });
    assert.ok((await supportSubjectsForCase(db, first.supportCase.id)).every((subject) => subject.status === "resolved" && subject.resolvedAt));
    assert.equal((await db.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = $1", [sessionId]))?.automation_status, "active");
  });
});

test("seller attention is priority ordered, merchant isolated, and has a zero-write read path", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const order = await qualifiedOrder(db, fixture);
    await db.execute("UPDATE orders SET status = 'paid' WHERE id = $1", [order.id]);
    await db.execute("UPDATE product_variants SET quantity_available = reserved_quantity + 2 WHERE id = $1", [fixture.variantId]);
    const before = await writeCounts(db);
    const summary = await getSellerAttentionSummary(db, { merchantId: fixture.merchantId, actorUserId: fixture.ownerId });
    assert.deepEqual(summary.items.map((item) => item.priority), [...summary.items.map((item) => item.priority)].sort());
    assert.ok(summary.items.some((item) => item.kind === "paid_order"));
    assert.ok(summary.items.some((item) => item.kind === "low_stock"));
    assert.ok(summary.items.every((item) => item.merchantId === fixture.merchantId && item.readOnly));
    assert.deepEqual(await writeCounts(db), before);
    await assert.rejects(getSellerAttentionSummary(db, { merchantId: fixture.merchantId, actorUserId: fixture.buyerId }), /current merchant owner/i);
  });
});

test("saved intents and alerts enforce ownership, consent, activation, quiet hours, deduplication, and opt-out", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const intent = await saveBuyerIntent(db, { buyerId: fixture.buyerId, intentType: "product", productId: fixture.productId, productVariantId: fixture.variantId });
    const consent = await setBuyerNotificationConsent(db, {
      buyerId: fixture.buyerId,
      purpose: "restock_alert",
      granted: true,
      templateName: "neo_restock_v1",
      templateVersion: "1",
      now: "2026-07-19T18:30:00.000Z",
    });
    const blocked = await scheduleRetentionAlert(db, {
      buyerId: fixture.buyerId,
      savedIntentId: intent.id,
      fact: { triggerType: "restock", variantId: fixture.variantId, previousAvailable: 0, currentAvailable: 2 },
      activation: { alertsEnabled: false, privacyFulfilmentComplete: true, templateApproved: true, exactTargetCertified: true },
    });
    assert.deepEqual(blocked.blockedReasons, ["feature_disabled"]);
    const activation = { alertsEnabled: true, privacyFulfilmentComplete: true, templateApproved: true, exactTargetCertified: true };
    const scheduled = await scheduleRetentionAlert(db, {
      buyerId: fixture.buyerId,
      savedIntentId: intent.id,
      fact: { triggerType: "restock", variantId: fixture.variantId, previousAvailable: 0, currentAvailable: 2 },
      activation,
      now: "2026-07-19T20:30:00.000Z",
    });
    assert.equal(scheduled.delivery?.scheduledFor, "2026-07-20T07:00:00.000Z");
    const duplicate = await scheduleRetentionAlert(db, {
      buyerId: fixture.buyerId,
      savedIntentId: intent.id,
      fact: { triggerType: "restock", variantId: fixture.variantId, previousAvailable: 0, currentAvailable: 2 },
      activation,
      now: "2026-07-19T20:31:00.000Z",
    });
    assert.equal(duplicate.duplicate, true);
    await setBuyerNotificationConsent(db, {
      buyerId: fixture.buyerId,
      purpose: "restock_alert",
      granted: false,
      templateName: consent.templateName,
      templateVersion: consent.templateVersion,
    });
    const queued = await queueDueRetentionAlert(db, { deliveryId: scheduled.delivery!.id, provider: "mock", activation, now: "2026-07-20T08:00:00.000Z" });
    assert.equal(queued.delivery.status, "cancelled");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE aggregate_type = 'retention_notification'"))?.count, 0);
  });
});

test("retention alert outcomes follow durable outbox delivery and ambiguity state", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const activation = { alertsEnabled: true, privacyFulfilmentComplete: true, templateApproved: true, exactTargetCertified: true };
    const firstIntent = await saveBuyerIntent(db, { buyerId: fixture.buyerId, intentType: "product", productId: fixture.productId, productVariantId: fixture.variantId });
    await setBuyerNotificationConsent(db, { buyerId: fixture.buyerId, purpose: "restock_alert", granted: true, templateName: "neo_restock_v1", templateVersion: "1" });
    const first = await scheduleRetentionAlert(db, {
      buyerId: fixture.buyerId,
      savedIntentId: firstIntent.id,
      fact: { triggerType: "restock", variantId: fixture.variantId, previousAvailable: 0, currentAvailable: 1 },
      activation,
      now: "2026-07-19T10:00:00.000Z",
    });
    await queueDueRetentionAlert(db, { deliveryId: first.delivery!.id, provider: "mock", activation, now: "2026-07-19T10:00:00.000Z" });
    const deliveredCommand = await claimNextOutboxCommand(db, "retention-delivery", { now: "2026-07-19T12:00:00.000Z" });
    await completeOutboxCommand(db, deliveredCommand!.id, { providerReference: "wamid.retention-delivered", response: { accepted: true }, now: "2026-07-19T12:00:01.000Z" });
    assert.deepEqual(
      await db.queryOne<{ status: string; provider_reference: string }>("SELECT status, provider_reference FROM buyer_notification_deliveries WHERE id = $1", [first.delivery!.id]),
      { status: "delivered", provider_reference: "wamid.retention-delivered" },
    );

    const secondProduct = await createProduct(db, { storeId: fixture.storeId, title: "Restock Sandals", category: "fashion", basePrice: 30000 });
    const secondVariant = await createProductVariant(db, { productId: secondProduct.id, sku: `restock-${crypto.randomUUID()}`, name: "40", price: 30000, initialStock: 1 });
    await publishProduct(db, secondProduct.id);
    const secondIntent = await saveBuyerIntent(db, { buyerId: fixture.buyerId, intentType: "product", productId: secondProduct.id, productVariantId: secondVariant.id });
    const second = await scheduleRetentionAlert(db, {
      buyerId: fixture.buyerId,
      savedIntentId: secondIntent.id,
      fact: { triggerType: "restock", variantId: secondVariant.id, previousAvailable: 0, currentAvailable: 1 },
      activation,
      now: "2026-07-19T12:30:00.000Z",
    });
    await queueDueRetentionAlert(db, { deliveryId: second.delivery!.id, provider: "mock", activation, now: "2026-07-19T12:30:00.000Z" });
    const ambiguousCommand = await claimNextOutboxCommand(db, "retention-ambiguous", { now: "2026-07-19T13:00:00.000Z" });
    await failOutboxCommand(db, ambiguousCommand!, new AmbiguousProviderError("Meta timed out after accepting the template"), "2026-07-19T13:00:01.000Z");
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM buyer_notification_deliveries WHERE id = $1", [second.delivery!.id]))?.status, "reconciling");
  });
});

test("retention evidence rejects mutation and deletion while allowing reference redaction", async () => {
  await withRetentionFixture(async (db, fixture) => {
    await saveBuyerIntent(db, { buyerId: fixture.buyerId, intentType: "search", query: "ankara shoes" });
    const event = await db.queryOne<{ id: string }>("SELECT id FROM commerce_retention_events WHERE actor_user_id = $1 LIMIT 1", [fixture.buyerId]);
    assert.ok(event);
    await assert.rejects(db.execute("UPDATE commerce_retention_events SET event_type = 'tampered' WHERE id = $1", [event!.id]), /append-only/i);
    await assert.rejects(db.execute("DELETE FROM commerce_retention_events WHERE id = $1", [event!.id]), /append-only/i);
    await db.execute("UPDATE commerce_retention_events SET actor_user_id = NULL WHERE id = $1", [event!.id]);
    assert.equal((await db.queryOne<{ actor_user_id: string | null }>("SELECT actor_user_id FROM commerce_retention_events WHERE id = $1", [event!.id]))?.actor_user_id, null);
  });
});

test("completed privacy review deletes saved intent and notification state while retention evidence remains pseudonymous-ready", async () => {
  await withRetentionFixture(async (db, fixture) => {
    await saveBuyerIntent(db, { buyerId: fixture.buyerId, intentType: "search", query: "red shoes", constraints: { maxPrice: 50000 } });
    await setBuyerNotificationConsent(db, { buyerId: fixture.buyerId, purpose: "saved_search_match", granted: true, templateName: "neo_search_v1", templateVersion: "1" });
    const evidenceBefore = Number((await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM commerce_retention_events WHERE actor_user_id = $1",
      [fixture.buyerId],
    ))?.count);
    const request = await createPrivacyDeletionRequest(db, { userId: fixture.buyerId, phoneNumber: fixture.buyerPhone });
    const admin = await createUser(db, { phoneNumber: uniquePhone("9"), roles: ["ops_admin"] });
    const review = await reviewPrivacyRequest(db, { actor: { actorType: "admin", actorId: admin.id }, requestId: request.request.id, status: "completed", notes: "Retention state removed; regulated commerce records retained." });
    assert.equal(review.status, "fulfilment_blocked");
    assert.equal(review.fulfilmentAssessment?.outcome, "blocked");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_saved_intents WHERE buyer_id = $1", [fixture.buyerId]))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_notification_consents WHERE buyer_id = $1", [fixture.buyerId]))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM commerce_retention_events WHERE actor_user_id = $1", [fixture.buyerId]))?.count, 0);
    assert.ok(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM commerce_retention_events WHERE actor_user_id IS NULL"))?.count) >= evidenceBefore);
  });
});

test("flagged WhatsApp retention routes expose attention, post-purchase controls, typed support, and cart-only reorder", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const order = await qualifiedOrder(db, fixture);
    const before = await commerceCounts(db);
    const actionKey = "retention-whatsapp-action-attestation-key";
    const ingest = async (event: WhatsAppInboundWebhookEvent, flags: { seller?: boolean; postPurchase?: boolean; reorder?: boolean }) => await ingestWhatsAppWebhook(db, {
      verifiedEvent: event,
      provider: mockWhatsAppProvider,
      identityHashSecret: actionKey,
      appUrl: "https://app.example.com",
      retentionSellerAttentionEnabled: flags.seller,
      retentionPostPurchaseEnabled: flags.postPurchase,
      retentionReorderEnabled: flags.reorder,
    });

    const attention = await ingest(retentionInbound("seller-attention", fixture.ownerPhone, "Show my attention centre"), { seller: true });
    assert.match(attention.outboundMessage?.body ?? "", /need attention|attention list is clear/i);

    const history = await ingest(retentionInbound("buyer-history", fixture.buyerPhone, "What items have I purchased so far?"), {});
    assert.match(history.outboundMessage?.body ?? "", /purchases and their current status/i);
    assert.match(JSON.stringify(history.outboundMessage?.rawPayload), new RegExp(order.orderNumber));

    const issueMenu = await ingest(retentionInbound("buyer-return-menu", fixture.buyerPhone, "Return help"), { postPurchase: true });
    assert.equal(issueMenu.outboundMessage?.messageType, "interactive");
    assert.match(issueMenu.outboundMessage?.body ?? "", /What went wrong with/i);
    const issueRows = (issueMenu.outboundMessage?.rawPayload as { interactive?: { sections?: Array<{ rows?: Array<{ id: string }> }> } } | undefined)?.interactive?.sections?.[0]?.rows ?? [];
    assert.equal(issueRows.length, 7);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM support_cases"))?.count, 0);

    const issueForm = await ingest(retentionInbound("buyer-return-choice", fixture.buyerPhone, "Return issue: wrong_item"), { postPurchase: true });
    const issueInteractive = (issueForm.outboundMessage?.rawPayload as { interactive?: { type?: string; buttons?: Array<{ title: string }> } } | undefined)?.interactive;
    assert.equal(issueForm.session.state, "buyer_return_claim_pending");
    assert.equal(issueInteractive?.type, "button");
    assert.deepEqual(issueInteractive?.buttons?.map((button) => button.title), ["Cancel return"]);
    assert.doesNotMatch(JSON.stringify(issueForm.outboundMessage?.rawPayload), /https?:|\/dispute|Upload evidence/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM support_cases"))?.count, 0);

    const cancelled = await ingest(retentionInbound("buyer-return-cancel", fixture.buyerPhone, "Cancel return"), {});
    assert.equal(cancelled.session.state, "buyer_return_cancelled");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM return_cases"))?.count, 0);

    const support = await ingest(retentionInbound("buyer-address-request", fixture.buyerPhone, "Change address"), { postPurchase: true });
    assert.match(support.outboundMessage?.body ?? "", /did not change the delivery address, shipment, or courier booking/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM support_case_subjects WHERE order_id = $1 AND request_type = 'change_address'", [order.id]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type IN ('logistics_quote', 'logistics_book')"))?.count, 0);

    await db.execute("UPDATE support_cases SET status = 'closed', closed_at = $1, updated_at = $2 WHERE chat_session_id = $3", [new Date().toISOString(), new Date().toISOString(), support.session.id]);
    await db.execute("UPDATE chat_sessions SET automation_status = 'active' WHERE id = $1", [support.session.id]);
    const reordered = await ingest(retentionInbound("buyer-reorder", fixture.buyerPhone, `Reorder ${order.orderNumber}`), { reorder: true });
    assert.match(reordered.outboundMessage?.body ?? "", /created a new cart using today’s price and stock/i);
    const reorderButtons = ((reordered.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ title: string }> } } | undefined)?.interactive?.buttons ?? []).map((button) => button.title);
    assert.deepEqual(reorderButtons, ["Review new cart", "Cancel"]);
    assert.deepEqual(await commerceCounts(db), { orders: before.orders, payments: before.payments, carts: before.carts + 1 });
  });
});

test("flagged WhatsApp unavailable search asks plain consent and exposes notification controls", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const planner: ConversationPlanner = {
      name: "retention-buyer-planner",
      async plan() {
        return {
          intent: "buyer_discovery", roleContext: "buyer", confidence: 1, replyMode: "text", action: "none", selectionIndex: 0,
          needsClarification: false, clarificationQuestion: "", language: "en-NG", reason: "explicit unavailable product test",
        };
      },
    };
    const ingest = async (id: string, body: string) => await ingestWhatsAppWebhook(db, {
      verifiedEvent: retentionInbound(id, fixture.buyerPhone, body),
      provider: mockWhatsAppProvider,
      identityHashSecret: "retention-saved-intent-attestation-key",
      conversationPlanner: planner,
      retentionSavedIntentsEnabled: true,
      retentionAlertsEnabled: true,
    });

    const unavailable = await ingest("saved-intent-unavailable", "Fitbit Air");
    assert.match(unavailable.outboundMessage?.body ?? "", /I couldn’t find ‘Fitbit Air’ in stock right now/i);
    assert.deepEqual(
      ((unavailable.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ title: string }> } }).interactive?.buttons ?? []).map((button) => button.title),
      ["Notify me", "No thanks"],
    );

    const saved = await ingest("saved-intent-notify", "Notify me");
    assert.match(saved.outboundMessage?.body ?? "", /I’ll notify you when Fitbit Air becomes available/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_saved_intents WHERE buyer_id = $1 AND status = 'active'", [fixture.buyerId]))?.count, 1);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM buyer_notification_consents WHERE buyer_id = $1 AND purpose = 'saved_search_match'", [fixture.buyerId]))?.status, "granted");

    const settings = await ingest("saved-intent-settings", "Notification settings");
    assert.match(settings.outboundMessage?.body ?? "", /Availability updates: On/i);
    assert.match(settings.outboundMessage?.body ?? "", /Quiet hours/i);
    const off = await ingest("saved-intent-off", "Turn off all");
    assert.match(off.outboundMessage?.body ?? "", /Availability updates: Off/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_notification_consents WHERE buyer_id = $1 AND status = 'granted'", [fixture.buyerId]))?.count, 0);
  });
});

test("personalisation never displaces the current explicit result order and exposes why and forget controls", async () => {
  await withRetentionFixture(async (db, fixture) => {
    const results = await searchPublishedProducts(db, "Ankara");
    const intent = await saveBuyerIntent(db, { buyerId: fixture.buyerId, intentType: "search", query: "ankara", constraints: { category: "fashion" } });
    const ranked = await rankPersonalisedDiscovery(db, { buyerId: fixture.buyerId, currentExplicitQuery: "Ankara", currentResults: results, enabled: true });
    assert.equal(ranked[0]?.result.product.id, results[0]?.product.id);
    assert.match(ranked[0]?.why ?? "", /current request/i);
    assert.deepEqual(ranked[0]?.forgettableSavedIntentIds, [intent.id]);
    const disabled = await rankPersonalisedDiscovery(db, { buyerId: fixture.buyerId, currentExplicitQuery: "Ankara", currentResults: results, enabled: false });
    assert.deepEqual(disabled[0]?.evidence, ["current_request", "current_catalogue_facts"]);
  });
});

type Fixture = { buyerId: string; buyerPhone: string; ownerId: string; ownerPhone: string; merchantId: string; storeId: string; productId: string; variantId: string };

async function withRetentionFixture(fn: (db: AppDatabase, fixture: Fixture) => Promise<void>): Promise<void> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const buyer = await createUser(db, { phoneNumber: uniquePhone("7"), roles: ["buyer"] });
    const owner = await createUser(db, { phoneNumber: uniquePhone("8"), roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Retention Shop", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active", verificationStatus: "verified" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Retention Shop", slug: `retention-${crypto.randomUUID()}`, status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Ankara Shoes", category: "fashion", basePrice: 50000 });
    const variant = await createProductVariant(db, { productId: product.id, sku: `ankara-${crypto.randomUUID()}`, name: "42", price: 50000, initialStock: 5 });
    await publishProduct(db, product.id);
    await fn(db, { buyerId: buyer.id, buyerPhone: buyer.phoneNumber, ownerId: owner.id, ownerPhone: owner.phoneNumber, merchantId: merchant.id, storeId: store.id, productId: product.id, variantId: variant.id });
  } finally {
    await db.close();
  }
}

async function qualifiedOrder(db: AppDatabase, fixture: Fixture) {
  const order = await createOrderFromVariant(db, {
    buyerId: fixture.buyerId,
    merchantId: fixture.merchantId,
    storeId: fixture.storeId,
    productVariantId: fixture.variantId,
    quantity: 1,
    actor: { actorType: "user", actorId: fixture.buyerId },
  });
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO payments (id, order_id, provider, method, status, amount, currency, provider_reference, neo_reference, confirmed_at, created_at, updated_at)
     VALUES ($1, $2, 'mock', 'payment_link', 'confirmed', $3, 'NGN', $4, $5, $6, $7, $8)`,
    [crypto.randomUUID(), order.id, order.total, `provider-${crypto.randomUUID()}`, `neo-${crypto.randomUUID()}`, now, now, now],
  );
  await db.execute("UPDATE orders SET status = 'completed', updated_at = $1 WHERE id = $2", [now, order.id]);
  return order;
}

async function commerceCounts(db: AppDatabase): Promise<{ orders: number; payments: number; carts: number }> {
  const row = await db.queryOne<{ orders: number; payments: number; carts: number }>(
    "SELECT (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM payments) AS payments, (SELECT COUNT(*) FROM carts) AS carts",
  );
  return { orders: Number(row!.orders), payments: Number(row!.payments), carts: Number(row!.carts) };
}

async function writeCounts(db: AppDatabase): Promise<Record<string, number>> {
  const row = await db.queryOne<Record<string, number>>(
    `SELECT (SELECT COUNT(*) FROM audit_logs) AS audits,
            (SELECT COUNT(*) FROM commerce_retention_events) AS retention,
            (SELECT COUNT(*) FROM outbox_commands) AS outbox`,
  );
  return { audits: Number(row!.audits), retention: Number(row!.retention), outbox: Number(row!.outbox) };
}

function uniquePhone(prefix: string): string {
  return `+23480${prefix}${String(Math.floor(Math.random() * 1_000_0000)).padStart(7, "0")}`;
}

function retentionInbound(id: string, fromPhoneNumber: string, body: string): WhatsAppInboundWebhookEvent {
  return {
    eventId: id,
    providerMessageId: id,
    fromPhoneNumber,
    messageType: "text",
    body,
    rawPayload: { id, body },
  };
}
