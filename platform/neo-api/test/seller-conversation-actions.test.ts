import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { createAddress, createMerchant, createStore, createUser, merchantForOwner, setMerchantPickupAddress, storeForMerchant } from "../src/commerce/commerce";
import { applyBuyerDiscoveryDialoguePolicy, SEMANTIC_TURN_DELTA_VERSION } from "../src/shared/conversation-policy";
import { compileConversationToolPlan } from "../src/shared/conversation-plan";
import { composeGroundedSellerActionResponse } from "../src/shared/conversation-response";
import { createProduct, createProductVariant, getProduct, getProductVariant, inventoryLedgerForVariant } from "../src/commerce/catalog";
import { emptyCommerceSessionState, type ConversationDecisionTrace } from "../src/shared/conversation-state";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { AmbiguousProviderError, claimNextOutboxCommand, completeOutboxCommand, failOutboxCommand, getOutboxCommand, resolveOutboxReconciliation, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { deliverWhatsAppOutboxCommand, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import {
  changeSellerShopNameOnceAction,
  registerSellerWorkspaceAction,
  publishSellerProductAction,
  executeSellerOrderFulfilmentAction,
  queueSellerCustomerFollowUpAction,
  sellerCustomerFollowUpDeliveryStatus,
  openSellerProtectedHandoffAction,
  replayFrozenSellerAction as replayFrozenSellerActionWithReceipt,
  sellerActionResultDigest,
  sellerFulfilmentReplayDigest,
  sellerReplayAuthorityDigest,
  type SellerOrderFulfilmentActionFact,
  type SellerProductPublicationActionFact,
  type SellerRegistrationActionFact,
  type SellerReplayAuthorityBinding,
} from "../src/commerce/seller-conversation-actions";
import { createOrderFromVariant, getOrder } from "../src/commerce/orders";
import { applySellerOrderAction } from "../src/commerce/seller-orders";
import type { RuntimeEnv } from "../src/shared/env";
import { setBuyerNotificationConsent } from "../src/shared/saved-intents";
import { initiatePayment, processPaymentWebhook } from "../src/shared/payments";
import { deliverShipmentBookingCommand, deliverShipmentQuoteCommand, latestPendingShipmentQuote, mockLogisticsProvider, processTrackingWebhook, queueShipmentQuote } from "../src/shared/shipments";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

function registrationTrace(): ConversationDecisionTrace {
  return {
    id: "decision-registration-1",
    intents: [{ type: "seller_registration_action", confidence: 1 }],
    entities: {},
    proposedStateChanges: [],
    requiredTools: ["create_seller_workspace"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: true,
    responsePlan: "Create or resume exactly one workspace owned by the canonical WhatsApp user.",
  };
}

function replayAuthority(
  chatSessionId: string,
  actorUserId: string,
  subjectType: SellerReplayAuthorityBinding["subjectType"],
  subjectId: string,
): SellerReplayAuthorityBinding {
  return { chatSessionId, sessionUserId: actorUserId, actorUserId, subjectType, subjectId };
}

function trustedReceipt(
  actionType: string,
  idempotencyKey: string,
  authority: SellerReplayAuthorityBinding,
  authorization: unknown,
  result: unknown,
) {
  return { actionType, idempotencyKey, actorUserId: authority.actorUserId, subjectType: authority.subjectType, subjectId: authority.subjectId, authorization, result, status: "completed" };
}

function replayFrozenSellerAction(
  input: Omit<Parameters<typeof replayFrozenSellerActionWithReceipt>[0], "production"> & {
    production: Omit<Parameters<typeof replayFrozenSellerActionWithReceipt>[0]["production"], "trustedReceipt"> & {
      trustedReceipt?: Parameters<typeof replayFrozenSellerActionWithReceipt>[0]["production"]["trustedReceipt"];
    };
  },
) {
  const production = input.production;
  return replayFrozenSellerActionWithReceipt({
    ...input,
    production: {
      ...production,
      trustedReceipt: production.trustedReceipt ?? trustedReceipt(
        production.tool === "queue_seller_customer_follow_up"
          ? "seller_customer_follow_up"
          : production.tool === "open_seller_protected_handoff" ? "seller_protected_handoff" : production.tool,
        production.idempotencyKey,
        production.authorityBinding,
        production.authorization,
        production.groundedResult,
      ),
    },
  });
}

async function durableProductInput(
  db: AppDatabase,
  input: {
    actorUserId: string;
    actorPhoneNumber: string;
    merchantId: string;
    storeId: string;
    checkpointId: string;
    draft: { title: string; category: string; description: string; price: number; stock: number; imageUrl?: string };
  },
) {
  const suffix = input.checkpointId.replaceAll(/[^a-z0-9-]/gi, "-");
  const chatSessionId = `product-session-${suffix}`;
  const messageEventId = `product-message-${suffix}`;
  const goalId = `product-goal-${suffix}`;
  const now = "2026-07-17T10:00:00.000Z";
  await db.execute(
    `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at)
     VALUES ($1, 'whatsapp', $2, $3, 'seller', 'product_creation', 'product_creation_confirm', '{}', $4, $5)`,
    [chatSessionId, input.actorUserId, input.actorPhoneNumber, now, now],
  );
  await db.execute(
    `INSERT INTO message_events (id, chat_session_id, provider, direction, provider_message_id, message_type, body, raw_payload, created_at)
     VALUES ($1, $2, 'mock', 'inbound', $3, 'text', 'product draft', '{}', $4)`,
    [messageEventId, chatSessionId, messageEventId, now],
  );
  await db.execute(
    `INSERT INTO conversation_shadow_goals (
       id, chat_session_id, actor_user_id, goal_type, status, schema_version, checkpoint, checkpoint_data_json,
       blocker, resume_policy, source_message_event_id, last_message_event_id, created_at, updated_at, expires_at
     ) VALUES ($1, $2, $3, 'product_creation', 'active', 'neo-conversation-shadow-v1', 'product_creation_confirm', $4,
       NULL, 'resume_if_fresh_then_revalidate', $5, $5, $6, $6, $7)`,
    [goalId, chatSessionId, input.actorUserId, JSON.stringify({ merchantId: input.merchantId, storeId: input.storeId, productCreation: { step: "confirm", checkpointId: input.checkpointId, ...input.draft } }), messageEventId, now, "2026-07-18T10:00:00.000Z"],
  );
  return {
    actorUserId: input.actorUserId,
    chatSessionId,
    merchantId: input.merchantId,
    storeId: input.storeId,
    idempotencyKey: `seller-product:${input.checkpointId}`,
    draftCheckpointId: input.checkpointId,
    draft: input.draft,
    now: new Date(now),
  };
}

test("seller registration is a versioned verified-identity action with a validated semantic policy", () => {
  const plan = compileConversationToolPlan(["create_seller_workspace"]);
  assert.deepEqual(plan.map((step) => step.tool), ["create_seller_workspace"]);
  assert.equal(plan[0]?.kind, "action");
  assert.equal(plan[0]?.authorization, "verified_identity");
  assert.equal(plan[0]?.idempotency, "unique_subject");

  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Register my shop",
    currentState: emptyCommerceSessionState("2026-07-17T10:00:00.000Z"),
    trace: registrationTrace(),
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "start", type: "seller_registration_action" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "none",
  });

  assert.equal(result.applied, true);
  assert.deepEqual(result.rejections, []);
  assert.equal(result.acceptedDelta?.goal.type, "seller_registration_action");
  assert.deepEqual(result.trace.requiredTools, ["create_seller_workspace"]);
});

test("seller registration creates one owner-bound workspace, resumes idempotently, and never verifies it", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348012345678", roles: ["buyer"] });
    await assert.rejects(registerSellerWorkspaceAction(db, {
      actorUserId: user.id,
      actorPhoneNumber: user.phoneNumber,
      idempotencyKey: "arbitrary-registration-key",
    }), /unique-subject idempotency/i);
    const first = await registerSellerWorkspaceAction(db, {
      actorUserId: user.id,
      actorPhoneNumber: "+2348012345678",
      idempotencyKey: `seller-workspace:${user.id}`,
    });
    const second = await registerSellerWorkspaceAction(db, {
      actorUserId: user.id,
      actorPhoneNumber: "08012345678",
      idempotencyKey: `seller-workspace:${user.id}`,
    });

    assert.equal(first.fact.outcome, "created");
    assert.equal(second.fact.outcome, "created");
    assert.equal(second.replayed, true);
    assert.equal(first.merchant.id, second.merchant.id);
    assert.equal(first.store.id, second.store.id);
    assert.equal(first.merchant.ownerUserId, user.id);
    assert.equal(first.merchant.verificationStatus, "unverified");
    assert.equal(first.fact.registrationSeparateFromVerification, true);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants WHERE owner_user_id = $1", [user.id]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM stores WHERE merchant_id = $1", [first.merchant.id]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts WHERE action_type = 'create_seller_workspace'", []))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_verification_attempts", []))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchant_identity_verification_requests", []))?.count, 0);
  } finally {
    await db.close();
  }
});

test("seller shop name change is owner-bound, audited, idempotent, and usable only once", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348012345678", roles: ["buyer"] });
    const workspace = await registerSellerWorkspaceAction(db, {
      actorUserId: user.id,
      actorPhoneNumber: user.phoneNumber,
      idempotencyKey: `seller-workspace:${user.id}`,
    });
    const changed = await changeSellerShopNameOnceAction(db, {
      actorUserId: user.id,
      merchantId: workspace.merchant.id,
      storeId: workspace.store.id,
      name: "Elim Water Store",
    });
    const replayed = await changeSellerShopNameOnceAction(db, {
      actorUserId: user.id,
      merchantId: workspace.merchant.id,
      storeId: workspace.store.id,
      name: "Elim Water Store",
    });

    assert.equal(changed.store.name, "Elim Water Store");
    assert.equal(changed.merchant.businessName, "Elim Water Store");
    assert.equal(changed.fact.alreadyApplied, false);
    assert.equal(replayed.fact.alreadyApplied, true);
    assert.equal(replayed.store.nameChangedByUserId, user.id);
    await assert.rejects(changeSellerShopNameOnceAction(db, {
      actorUserId: user.id,
      merchantId: workspace.merchant.id,
      storeId: workspace.store.id,
      name: "Another Name",
    }), /already been used/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'seller.shop_name_changed_once'"))?.count, 1);
  } finally {
    await db.close();
  }
});

test("seller registration repairs an interrupted owner workspace without replacing the merchant", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348099990000", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: user.id,
      businessName: "Interrupted Shop",
      category: "general",
      whatsappNumber: user.phoneNumber,
    });
    const result = await registerSellerWorkspaceAction(db, {
      actorUserId: user.id,
      actorPhoneNumber: user.phoneNumber,
      idempotencyKey: `seller-workspace:${user.id}`,
    });

    assert.equal(result.fact.outcome, "store_repaired");
    assert.equal(result.merchant.id, merchant.id);
    assert.equal((await merchantForOwner(db, user.id))?.id, merchant.id);
    assert.equal((await storeForMerchant(db, merchant.id))?.id, result.store.id);
  } finally {
    await db.close();
  }
});

test("seller registration resumes an existing complete workspace and rejects another owner using its command key", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348091000000", roles: ["merchant_owner"] });
    const other = await createUser(db, { phoneNumber: "+2348092000000", roles: ["buyer"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Existing Shop",
      category: "general",
      whatsappNumber: owner.phoneNumber,
    });
    await createStore(db, { merchantId: merchant.id, name: "Existing Shop", slug: "existing-shop" });

    const resumed = await registerSellerWorkspaceAction(db, {
      actorUserId: owner.id,
      actorPhoneNumber: owner.phoneNumber,
      idempotencyKey: `seller-workspace:${owner.id}`,
    });
    assert.equal(resumed.fact.outcome, "resumed");
    assert.equal(resumed.merchant.id, merchant.id);

    await assert.rejects(
      registerSellerWorkspaceAction(db, {
        actorUserId: other.id,
        actorPhoneNumber: other.phoneNumber,
        idempotencyKey: `seller-workspace:${owner.id}`,
      }),
      /unique-subject idempotency/i,
    );
    assert.equal(await merchantForOwner(db, other.id), undefined);
  } finally {
    await db.close();
  }
});

test("seller registration rejects canonical-phone drift and rolls merchant creation back with store failure", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348088880000", roles: ["buyer"] });
    await assert.rejects(
      registerSellerWorkspaceAction(db, {
        actorUserId: user.id,
        actorPhoneNumber: "+2348077770000",
        idempotencyKey: `seller-workspace:${user.id}`,
      }),
      /canonical WhatsApp identity/i,
    );
    assert.equal(await merchantForOwner(db, user.id), undefined);

    await db.execute(`CREATE FUNCTION fail_registration_store() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'store write failed';
      END;
    $$ LANGUAGE plpgsql`);
    await db.execute("CREATE TRIGGER fail_registration_store BEFORE INSERT ON stores FOR EACH ROW EXECUTE FUNCTION fail_registration_store()");
    await assert.rejects(
      registerSellerWorkspaceAction(db, {
        actorUserId: user.id,
        actorPhoneNumber: user.phoneNumber,
        idempotencyKey: `seller-workspace:${user.id}`,
      }),
      /store write failed/i,
    );
    assert.equal(await merchantForOwner(db, user.id), undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts", []))?.count, 0);
  } finally {
    await db.close();
  }
});

test("concurrent seller registration converges on one merchant, store, and completed receipt", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348070000000", roles: ["buyer"] });
    const inputs = Array.from({ length: 4 }, () => ({
      actorUserId: user.id,
      actorPhoneNumber: user.phoneNumber,
      idempotencyKey: `seller-workspace:${user.id}`,
    }));
    const results = await Promise.all(inputs.map((input) => registerSellerWorkspaceAction(db, input)));
    assert.equal(new Set(results.map((result) => result.merchant.id)).size, 1);
    assert.equal(new Set(results.map((result) => result.store.id)).size, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants", []))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM stores", []))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts", []))?.count, 1);
  } finally {
    await db.close();
  }
});

test("seller registration composition and frozen replay disclose only exact created facts with zero effects", async () => {
  const fact: SellerRegistrationActionFact = {
    authorization: { kind: "verified_identity", actorUserId: "owner-1", subjectUserId: "owner-1" },
    outcome: "created",
    merchantId: "merchant-1",
    storeId: "store-1",
    merchantName: "WhatsApp Shop 9087",
    merchantStatus: "draft",
    storeStatus: "draft",
    verificationStatus: "unverified",
    registrationSeparateFromVerification: true,
  };
  const composition = composeGroundedSellerActionResponse({
    purpose: "seller_registration_completed",
    tool: "create_seller_workspace",
    fact,
    body: "Your shop workspace is ready. Verification remains a separate protected step.",
  });
  assert.equal(composition.purpose, "seller_registration_completed");
  assert.deepEqual(composition.groundedFacts[0]?.value, fact);
  assert.doesNotMatch(JSON.stringify(composition), /234|phone|token|nin|bvn/i);

  let databaseEffects = 0;
  let providerEffects = 0;
  const authorityBinding = replayAuthority("session-1", "owner-1", "user", "owner-1");
  const replay = replayFrozenSellerAction({
    production: {
      version: "neo-seller-action-replay-v1",
      tool: "create_seller_workspace",
      idempotencyKey: "seller-workspace:owner-1",
      authorization: fact.authorization,
      authorityBinding,
      authorityDigest: sellerReplayAuthorityDigest(authorityBinding),
      result: fact,
      resultDigest: sellerActionResultDigest(fact),
      groundedResult: structuredClone(fact),
      groundedResultDigest: sellerActionResultDigest(fact),
    },
    candidate: {
      tool: "create_seller_workspace",
      idempotencyKey: "seller-workspace:owner-1",
      authorityBinding: structuredClone(authorityBinding),
      authorityDigest: sellerReplayAuthorityDigest(authorityBinding),
    },
    effects: {
      database: () => { databaseEffects += 1; },
      provider: () => { providerEffects += 1; },
    },
  });
  assert.deepEqual(replay.result, fact);
  assert.deepEqual(replay.effects, { databaseReads: 0, databaseWrites: 0, providerCalls: 0 });
  assert.equal(databaseEffects, 0);
  assert.equal(providerEffects, 0);

  assert.throws(() => replayFrozenSellerAction({
    production: {
      version: "neo-seller-action-replay-v1",
      tool: "create_seller_workspace",
      idempotencyKey: "seller-workspace:owner-1",
      authorization: fact.authorization,
      authorityBinding,
      authorityDigest: sellerReplayAuthorityDigest(authorityBinding),
      result: fact,
      resultDigest: sellerActionResultDigest(fact),
      groundedResult: structuredClone(fact),
      groundedResultDigest: sellerActionResultDigest(fact),
    },
    candidate: { tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-1", authorityBinding: { ...authorityBinding, actorUserId: "owner-2" }, authorityDigest: sellerReplayAuthorityDigest({ ...authorityBinding, actorUserId: "owner-2" }) },
  }), /authority drift/i);
  assert.throws(() => replayFrozenSellerAction({
    production: {
      version: "neo-seller-action-replay-v1",
      tool: "create_seller_workspace",
      idempotencyKey: "seller-workspace:owner-1",
      authorization: fact.authorization,
      authorityBinding,
      authorityDigest: sellerReplayAuthorityDigest(authorityBinding),
      result: { ...fact, storeId: "tampered-store" },
      resultDigest: sellerActionResultDigest(fact),
      groundedResult: structuredClone(fact),
      groundedResultDigest: sellerActionResultDigest(fact),
    },
    candidate: { tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-1", authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding) },
  }), /receipt binding|result binding/i);

  for (const [field, value] of [["chatSessionId", "session-2"], ["sessionUserId", "owner-2"], ["actorUserId", "owner-2"], ["subjectId", "owner-2"]] as const) {
    const tampered = { ...authorityBinding, [field]: value };
    assert.throws(() => replayFrozenSellerAction({
      production: { version: "neo-seller-action-replay-v1", tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-1", authorization: fact.authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult: structuredClone(fact), groundedResultDigest: sellerActionResultDigest(fact) },
      candidate: { tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-1", authorityBinding: tampered, authorityDigest: sellerReplayAuthorityDigest(tampered) },
    }), /authority drift/i, field);
  }
  assert.throws(() => replayFrozenSellerAction({
    production: { version: "neo-seller-action-replay-v1", tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-1", authorization: fact.authorization, authorityBinding, authorityDigest: "0".repeat(64), result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult: structuredClone(fact), groundedResultDigest: sellerActionResultDigest(fact) },
    candidate: { tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-1", authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding) },
  }), /authority digest/i);
  const coherentFact: SellerRegistrationActionFact = {
    ...fact,
    authorization: { kind: "verified_identity", actorUserId: "owner-2", subjectUserId: "owner-2" },
  };
  const coherentAuthority = replayAuthority("session-1", "owner-2", "user", "owner-2");
  assert.throws(() => replayFrozenSellerAction({
    production: {
      version: "neo-seller-action-replay-v1", tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-2",
      authorization: coherentFact.authorization, authorityBinding: coherentAuthority, authorityDigest: sellerReplayAuthorityDigest(coherentAuthority),
      result: coherentFact, resultDigest: sellerActionResultDigest(coherentFact), groundedResult: fact, groundedResultDigest: sellerActionResultDigest(fact),
    },
    candidate: { tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-2", authorityBinding: structuredClone(coherentAuthority), authorityDigest: sellerReplayAuthorityDigest(coherentAuthority) },
  }), /trusted receipt binding/i);
});

test("seller product publication is a distinct verified-seller action policy", () => {
  assert.deepEqual(compileConversationToolPlan(["publish_seller_product"]), [{
    tool: "publish_seller_product", kind: "action", dependencies: [], authorization: "verified_seller", idempotency: "unique_subject", requested: true,
  }]);
  const trace = {
    id: "publish-policy", intents: [{ type: "seller_product_publication_action" as const, confidence: 1 }], entities: {}, proposedStateChanges: [],
    requiredTools: ["publish_seller_product" as const], missingInformation: [], requiresConfirmation: false, confirmationProvided: true, responsePlan: "Publish the exact confirmed draft.",
  };
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true, message: "Publish", currentState: emptyCommerceSessionState(new Date().toISOString()), trace,
    semanticDelta: { schemaVersion: "neo-semantic-turn-delta-v2", dialogueActs: ["confirm"], goal: { operation: "continue", type: "seller_product_publication_action" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "none",
  });
  assert.equal(result.applied, true);
});

test("seller product publication commits product, variant, inventory, publication, and receipt once", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348050000015", roles: ["merchant_owner"] });
    const registration = await registerSellerWorkspaceAction(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, idempotencyKey: `seller-workspace:${owner.id}` });
    const input = await durableProductInput(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, merchantId: registration.merchant.id, storeId: registration.store.id, checkpointId: "checkpoint-15", draft: { title: "Linen shirt", category: "fashion", description: "Breathable linen shirt", price: 2500000, stock: 4 } });
    const first = await publishSellerProductAction(db, input);
    const replay = await publishSellerProductAction(db, input);
    assert.equal(first.fact.productStatus, "published");
    assert.equal(first.fact.initialStock, 4);
    assert.equal(replay.replayed, true);
    assert.equal(replay.product.id, first.product.id);
    assert.equal((await inventoryLedgerForVariant(db, first.variant.id)).filter((entry) => entry.type === "initial_stock").length, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM product_variants"))?.count, 1);
  } finally { await db.close(); }
});

test("seller product publication rejects wrong ownership, stale checkpoints, invalid media, and rolls back partial creation", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348050000025", roles: ["merchant_owner"] });
    const other = await createUser(db, { phoneNumber: "+2348050000035", roles: ["merchant_owner"] });
    const registration = await registerSellerWorkspaceAction(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, idempotencyKey: `seller-workspace:${owner.id}` });
    const otherRegistration = await registerSellerWorkspaceAction(db, { actorUserId: other.id, actorPhoneNumber: other.phoneNumber, idempotencyKey: `seller-workspace:${other.id}` });
    const base = await durableProductInput(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, merchantId: registration.merchant.id, storeId: registration.store.id, checkpointId: "checkpoint-25", draft: { title: "Canvas bag", category: "fashion", description: "Strong canvas bag", price: 1800000, stock: 2 } });
    await assert.rejects(publishSellerProductAction(db, { ...base, actorUserId: other.id }), /owner/i);
    await assert.rejects(publishSellerProductAction(db, { ...base, storeId: otherRegistration.store.id }), /owned store/i);
    await assert.rejects(publishSellerProductAction(db, { ...base, idempotencyKey: "seller-product:wrong-checkpoint" }), /checkpoint idempotency/i);
    await assert.rejects(publishSellerProductAction(db, { ...base, draft: { ...base.draft, title: "" } }), /title/i);
    await assert.rejects(publishSellerProductAction(db, { ...base, draft: { ...base.draft, price: 0 } }), /price/i);
    await assert.rejects(publishSellerProductAction(db, { ...base, draft: { ...base.draft, stock: 0 } }), /stock/i);
    await assert.rejects(publishSellerProductAction(db, { ...base, draft: { ...base.draft, imageUrl: "http://unsafe.test/bag.jpg" } }), /https/i);
    const unavailableMedia = await durableProductInput(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, merchantId: registration.merchant.id, storeId: registration.store.id, checkpointId: "unavailable-media", draft: { ...base.draft, title: "Unavailable image item", imageUrl: "https://media.test/missing.jpg" } });
    await assert.rejects(publishSellerProductAction(db, { ...unavailableMedia, mediaAvailable: async () => false }), /media is unavailable/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM product_variants"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger"))?.count, 0);
    await assert.rejects(publishSellerProductAction(db, { ...base, chatSessionId: "another-session" }), /checkpoint/i);
    const durable = await db.queryOne<{ checkpoint_data_json: string }>("SELECT checkpoint_data_json FROM conversation_shadow_goals WHERE chat_session_id = $1", [base.chatSessionId]);
    assert.ok(durable);
    const changedCheckpoint = JSON.parse(durable.checkpoint_data_json) as { productCreation: { stock: number } };
    changedCheckpoint.productCreation.stock = 3;
    await db.execute("UPDATE conversation_shadow_goals SET checkpoint_data_json = $1, updated_at = $2 WHERE chat_session_id = $3", [JSON.stringify(changedCheckpoint), "2026-07-17T10:01:00.000Z", base.chatSessionId]);
    await assert.rejects(publishSellerProductAction(db, base), /binding|stale/i);
    await db.execute("UPDATE conversation_shadow_goals SET checkpoint_data_json = $1, updated_at = $2 WHERE chat_session_id = $3", [durable.checkpoint_data_json, "2026-07-17T10:02:00.000Z", base.chatSessionId]);
    const created = await publishSellerProductAction(db, base);
    assert.match(created.fact.draftCheckpointVersion, /^product-goal-/);
    assert.match(created.fact.draftCheckpointDigest, /^[0-9a-f]{64}$/);
    await assert.rejects(publishSellerProductAction(db, { ...base, draft: { ...base.draft, stock: 3 } }), /stale|tampered/i);
    assert.equal((await getProduct(db, created.product.id)).status, "published");
    await db.execute(`CREATE FUNCTION fail_product_variant() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'variant failure';
      END;
    $$ LANGUAGE plpgsql`);
    await db.execute("CREATE TRIGGER fail_product_variant BEFORE INSERT ON product_variants FOR EACH ROW EXECUTE FUNCTION fail_product_variant()");
    const rollbackInput = await durableProductInput(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, merchantId: registration.merchant.id, storeId: registration.store.id, checkpointId: "rollback", draft: { ...base.draft, title: "Rollback item" } });
    await assert.rejects(publishSellerProductAction(db, rollbackInput), /variant failure/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count, 1);
  } finally { await db.close(); }
});

test("concurrent seller product confirmation converges on one published SKU and frozen replay has zero effects", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348050000045", roles: ["merchant_owner"] });
    const registration = await registerSellerWorkspaceAction(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, idempotencyKey: `seller-workspace:${owner.id}` });
    const input = await durableProductInput(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, merchantId: registration.merchant.id, storeId: registration.store.id, checkpointId: "concurrent", draft: { title: "Leather sandals", category: "fashion", description: "Handmade leather sandals", price: 3200000, stock: 5 } });
    const results = await Promise.all(Array.from({ length: 6 }, () => publishSellerProductAction(db, input)));
    assert.equal(new Set(results.map((result) => result.product.id)).size, 1);
    assert.equal(new Set(results.map((result) => result.variant.sku)).size, 1);
    const fact = results[0]!.fact;
    const composition = composeGroundedSellerActionResponse({ purpose: "seller_product_published", tool: "publish_seller_product", fact, body: "Published Leather sandals with 5 in stock." });
    assert.equal(composition.purpose, "seller_product_published");
    const authorityBinding = replayAuthority("product-session", owner.id, "merchant", registration.merchant.id);
    const checkpointBinding = { id: fact.draftCheckpointId, version: fact.draftCheckpointVersion, digest: fact.draftCheckpointDigest };
    const production = { version: "neo-seller-action-replay-v1" as const, tool: "publish_seller_product", idempotencyKey: input.idempotencyKey, authorization: fact.authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), checkpointBinding, result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult: structuredClone(fact), groundedResultDigest: sellerActionResultDigest(fact) };
    const replay = replayFrozenSellerAction({ production, candidate: { tool: "publish_seller_product", idempotencyKey: input.idempotencyKey, authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding), checkpointBinding: structuredClone(checkpointBinding) } });
    assert.deepEqual(replay.effects, { databaseReads: 0, databaseWrites: 0, providerCalls: 0 });
    assert.throws(() => replayFrozenSellerAction({ production, candidate: { tool: "publish_seller_product", idempotencyKey: input.idempotencyKey, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), checkpointBinding: { ...checkpointBinding, version: `${checkpointBinding.version}:tampered` } } }), /checkpoint binding/i);
    assert.throws(() => replayFrozenSellerAction({ production, candidate: { tool: "publish_seller_product", idempotencyKey: input.idempotencyKey, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), checkpointBinding: { ...checkpointBinding, digest: "0".repeat(64) } } }), /checkpoint binding/i);
    const coherentFact: SellerProductPublicationActionFact = { ...fact, merchantId: "merchant-tampered", authorization: { ...fact.authorization, merchantId: "merchant-tampered" } };
    const coherentAuthority = replayAuthority("product-session", owner.id, "merchant", "merchant-tampered");
    assert.throws(() => replayFrozenSellerAction({
      production: { ...production, authorization: coherentFact.authorization, authorityBinding: coherentAuthority, authorityDigest: sellerReplayAuthorityDigest(coherentAuthority), result: coherentFact, resultDigest: sellerActionResultDigest(coherentFact) },
      candidate: { tool: "publish_seller_product", idempotencyKey: input.idempotencyKey, authorityBinding: structuredClone(coherentAuthority), authorityDigest: sellerReplayAuthorityDigest(coherentAuthority), checkpointBinding: structuredClone(checkpointBinding) },
    }), /trusted receipt binding/i);
  } finally { await db.close(); }
});

test("seller fulfilment actions advance one paid merchant-owned state at a time and queue dispatch idempotently", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348050000065", roles: ["merchant_owner"] });
    const buyer = await createUser(db, { phoneNumber: "+2348050000075", roles: ["buyer"] });
    const pickup = await createAddress(db, { userId: owner.id, recipientName: "Seller", phoneNumber: owner.phoneNumber, line1: "1 Seller Road", city: "Lagos", state: "Lagos" });
    const delivery = await createAddress(db, { userId: buyer.id, recipientName: "Buyer", phoneNumber: buyer.phoneNumber, line1: "2 Buyer Road", city: "Lagos", state: "Lagos" });
    const registration = await registerSellerWorkspaceAction(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, idempotencyKey: `seller-workspace:${owner.id}` });
    await db.execute("UPDATE merchants SET pickup_address_id = $1 WHERE id = $2", [pickup.id, registration.merchant.id]);
    const listing = await publishSellerProductAction(db, await durableProductInput(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, merchantId: registration.merchant.id, storeId: registration.store.id, checkpointId: "fulfilment", draft: { title: "Fulfilment item", category: "general", description: "Order fulfilment fixture", price: 1200000, stock: 5 } }));
    const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: registration.merchant.id, storeId: registration.store.id, productVariantId: listing.variant.id, quantity: 1, deliveryAddressId: delivery.id, actor: { actorType: "user", actorId: buyer.id } });
    const otherOwner = await createUser(db, { phoneNumber: "+2348050000085", roles: ["merchant_owner"] });
    const otherRegistration = await registerSellerWorkspaceAction(db, { actorUserId: otherOwner.id, actorPhoneNumber: otherOwner.phoneNumber, idempotencyKey: `seller-workspace:${otherOwner.id}` });
    await assert.rejects(executeSellerOrderFulfilmentAction(db, { actorUserId: otherOwner.id, merchantId: otherRegistration.merchant.id, orderId: order.id, action: "confirm_stock", expectedOrderStatus: "awaiting_payment", idempotencyKey: `seller-order:${order.id}:wrong-merchant` }), /linked to this seller/i);
    await assert.rejects(executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "confirm_stock", expectedOrderStatus: "awaiting_payment", idempotencyKey: `seller-order:${order.id}:unpaid` }), /confirmed buyer payment/i);
    const payment = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
    await processPaymentWebhook(db, { payload: { eventId: "fulfilment-payment", providerReference: payment.providerReference, status: "confirmed", confirmedAt: new Date().toISOString() } });
    const paymentCommand = await claimNextOutboxCommand(db, "seller-payment-worker", { now: new Date().toISOString() });
    if (paymentCommand?.commandType === "payment_initialize") {
      await completeOutboxCommand(db, paymentCommand.id, { providerReference: payment.providerReference });
    }
    const act = async (action: "confirm_stock" | "mark_preparing" | "mark_ready", expectedOrderStatus: string) => await executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action, expectedOrderStatus, idempotencyKey: `seller-order:${order.id}:${action}` });
    const accepted = await act("confirm_stock", "paid");
    assert.equal(accepted.order.status, "accepted");
    assert.equal((await act("confirm_stock", "paid")).replayed, true);
    await assert.rejects(executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "mark_ready", expectedOrderStatus: "accepted", idempotencyKey: `seller-order:${order.id}:mark-ready-invalid` }), /legal|transition|preparing|cannot move/i);
    const preparing = await act("mark_preparing", "accepted");
    assert.equal(preparing.order.status, "preparing");
    const [ready, readyReplay] = await Promise.all([act("mark_ready", "preparing"), act("mark_ready", "preparing")]);
    assert.equal(ready.order.status, "ready_for_dispatch");
    assert.equal(readyReplay.order.id, ready.order.id);
    const quoted = await executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "request_dispatch", expectedOrderStatus: "ready_for_dispatch", idempotencyKey: `seller-order:${order.id}:request`, logisticsProvider: mockLogisticsProvider });
    assert.equal(quoted.fact.providerOutcome, "queued");
    assert.ok(quoted.fact.providerCommandId);
    const quoteComposition = composeGroundedSellerActionResponse({ purpose: "seller_order_action_completed", tool: "seller_order_request_dispatch", fact: quoted.fact, body: "Dispatch quote request queued." });
    assert.deepEqual({ recovery: quoteComposition.recovery, nextStep: quoteComposition.nextStep, surface: quoteComposition.surface }, { recovery: "wait_for_provider_confirmation", nextStep: "refresh_seller_order", surface: "text" });
    const quoteCommand = await claimNextOutboxCommand(db, "seller-quote-worker", { now: new Date().toISOString() });
    assert.equal(quoteCommand?.commandType, "logistics_quote");
    let ambiguousQuoteCalls = 0;
    const ambiguousQuoteProvider = {
      ...mockLogisticsProvider,
      quoteShipment() {
        ambiguousQuoteCalls += 1;
        throw new AmbiguousProviderError("Courier quote timed out after an unknown provider outcome.");
      },
    };
    let ambiguousQuoteError: unknown;
    try {
      await deliverShipmentQuoteCommand(db, quoteCommand as Parameters<typeof deliverShipmentQuoteCommand>[1], ambiguousQuoteProvider);
    } catch (error) {
      ambiguousQuoteError = error;
    }
    assert.ok(ambiguousQuoteError instanceof AmbiguousProviderError);
    const reconcilingQuote = await failOutboxCommand(db, quoteCommand!, ambiguousQuoteError);
    assert.equal(reconcilingQuote.status, "reconciling");
    const quotedReplay = await executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "request_dispatch", expectedOrderStatus: "ready_for_dispatch", idempotencyKey: `seller-order:${order.id}:request`, logisticsProvider: ambiguousQuoteProvider });
    assert.equal(quotedReplay.replayed, true);
    assert.equal(ambiguousQuoteCalls, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type = 'logistics_quote' AND aggregate_id = $1", [order.id]))?.count, 1);
    await resolveOutboxReconciliation(db, quoteCommand!.id, { outcome: "failed", actor: { actorType: "system", actorId: "seller-quote-reconciler" }, note: "Provider confirmed no quote was created." });
    const retriedQuote = await executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "request_dispatch", expectedOrderStatus: "ready_for_dispatch", idempotencyKey: `seller-order:${order.id}:request-after-reconciliation`, logisticsProvider: mockLogisticsProvider });
    assert.equal(retriedQuote.fact.providerOutcome, "queued");
    const retriedQuoteCommand = await claimNextOutboxCommand(db, "seller-quote-worker-retry", { now: new Date().toISOString() });
    assert.equal(retriedQuoteCommand?.commandType, "logistics_quote");
    const quoteDelivery = await deliverShipmentQuoteCommand(db, retriedQuoteCommand as Parameters<typeof deliverShipmentQuoteCommand>[1], mockLogisticsProvider);
    await completeOutboxCommand(db, retriedQuoteCommand!.id, quoteDelivery);
    const queued = await executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "confirm_dispatch", expectedOrderStatus: "ready_for_dispatch", expectedQuoteId: quoteDelivery.response.id, idempotencyKey: `seller-order:${order.id}:confirm`, logisticsProvider: mockLogisticsProvider, logisticsDeliveryMode: "outbox" });
    assert.equal(queued.fact.providerOutcome, "queued");
    const queuedReplay = await executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "confirm_dispatch", expectedOrderStatus: "ready_for_dispatch", expectedQuoteId: quoteDelivery.response.id, idempotencyKey: `seller-order:${order.id}:confirm`, logisticsProvider: mockLogisticsProvider, logisticsDeliveryMode: "outbox" });
    assert.equal(queuedReplay.replayed, true);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE aggregate_id = $1", [quoteDelivery.response.id]))?.count, 1);
    await db.execute("UPDATE orders SET status = 'delivered' WHERE id = $1", [order.id]);
    await assert.rejects(executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "complete_order", expectedOrderStatus: "delivered", idempotencyKey: `seller-order:${order.id}:complete-without-shipment` }), /provider-evidenced delivered shipment/i);
    await db.execute("UPDATE orders SET status = 'ready_for_dispatch' WHERE id = $1", [order.id]);
    const bookingCommand = await claimNextOutboxCommand(db, "seller-logistics-worker", { now: new Date().toISOString() });
    assert.equal(bookingCommand?.commandType, "logistics_book");
    const booking = await deliverShipmentBookingCommand(db, bookingCommand as Parameters<typeof deliverShipmentBookingCommand>[1], mockLogisticsProvider);
    await completeOutboxCommand(db, bookingCommand!.id, booking);
    await processTrackingWebhook(db, { payload: { eventId: "seller-fulfilment-delivered", trackingNumber: booking.response.trackingNumber, status: "delivered", description: "Delivered to buyer" } });
    const completed = await executeSellerOrderFulfilmentAction(db, { actorUserId: owner.id, merchantId: registration.merchant.id, orderId: order.id, action: "complete_order", expectedOrderStatus: "delivered", idempotencyKey: `seller-order:${order.id}:complete` });
    assert.equal(completed.order.status, "completed");
    assert.equal(completed.fact.completionEvidence?.shipmentStatus, "delivered");
    const composition = composeGroundedSellerActionResponse({ purpose: "seller_order_action_completed", tool: "seller_order_complete_order", fact: completed.fact, body: `Order ${completed.order.orderNumber} completed.` });
    assert.equal(composition.purpose, "seller_order_action_completed");
    const authorityBinding = replayAuthority("fulfilment-session", owner.id, "order", order.id);
    const fulfilmentBinding = { orderId: completed.fact.orderId, action: completed.fact.action, ...(completed.fact.quoteId ? { quoteId: completed.fact.quoteId } : {}), ...(completed.fact.shipmentId ? { shipmentId: completed.fact.shipmentId } : {}), providerOutcome: completed.fact.providerOutcome, ...(completed.fact.providerCommandId ? { providerCommandId: completed.fact.providerCommandId } : {}) };
    const production = { version: "neo-seller-action-replay-v1" as const, tool: "seller_order_complete_order", idempotencyKey: `seller-order:${order.id}:complete`, authorization: completed.fact.authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), fulfilmentBinding, fulfilmentDigest: sellerFulfilmentReplayDigest(fulfilmentBinding), result: completed.fact, resultDigest: sellerActionResultDigest(completed.fact), groundedResult: structuredClone(completed.fact), groundedResultDigest: sellerActionResultDigest(completed.fact) };
    const replay = replayFrozenSellerAction({ production, candidate: { tool: "seller_order_complete_order", idempotencyKey: `seller-order:${order.id}:complete`, authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding), fulfilmentBinding: structuredClone(fulfilmentBinding), fulfilmentDigest: sellerFulfilmentReplayDigest(fulfilmentBinding) } });
    assert.deepEqual(replay.effects, { databaseReads: 0, databaseWrites: 0, providerCalls: 0 });
    const tamperedFulfilment = { ...fulfilmentBinding, shipmentId: "other-shipment" };
    assert.throws(() => replayFrozenSellerAction({ production, candidate: { tool: "seller_order_complete_order", idempotencyKey: `seller-order:${order.id}:complete`, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), fulfilmentBinding: tamperedFulfilment, fulfilmentDigest: sellerFulfilmentReplayDigest(tamperedFulfilment) } }), /evidence binding/i);
    const coherentFact: SellerOrderFulfilmentActionFact = { ...completed.fact, orderId: "order-tampered" };
    const coherentAuthority = replayAuthority("fulfilment-session", owner.id, "order", "order-tampered");
    const coherentFulfilment = { ...fulfilmentBinding, orderId: "order-tampered" };
    assert.throws(() => replayFrozenSellerAction({
      production: { ...production, authorityBinding: coherentAuthority, authorityDigest: sellerReplayAuthorityDigest(coherentAuthority), fulfilmentBinding: coherentFulfilment, fulfilmentDigest: sellerFulfilmentReplayDigest(coherentFulfilment), result: coherentFact, resultDigest: sellerActionResultDigest(coherentFact) },
      candidate: { tool: "seller_order_complete_order", idempotencyKey: `seller-order:${order.id}:complete`, authorityBinding: structuredClone(coherentAuthority), authorityDigest: sellerReplayAuthorityDigest(coherentAuthority), fulfilmentBinding: structuredClone(coherentFulfilment), fulfilmentDigest: sellerFulfilmentReplayDigest(coherentFulfilment) },
    }), /trusted receipt binding/i);
  } finally { await db.close(); }
});

test("seller follow-up queues one approved merchant-owned template without buyer sessions and frozen replay is inert", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348050000115", roles: ["merchant_owner"] });
    const buyer = await createUser(db, { phoneNumber: "+2348050000125", roles: ["buyer"] });
    const outsider = await createUser(db, { phoneNumber: "+2348050000135", roles: ["buyer"] });
    const otherOwner = await createUser(db, { phoneNumber: "+2348050000145", roles: ["merchant_owner"] });
    const registration = await registerSellerWorkspaceAction(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, idempotencyKey: `seller-workspace:${owner.id}` });
    const listing = await publishSellerProductAction(db, await durableProductInput(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, merchantId: registration.merchant.id, storeId: registration.store.id, checkpointId: "follow-up", draft: { title: "Follow-up item", category: "general", description: "Follow-up fixture", price: 1500000, stock: 4 } }));
    await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: registration.merchant.id, storeId: registration.store.id, productVariantId: listing.variant.id, quantity: 1, actor: { actorType: "user", actorId: buyer.id } });
    const input = { actorUserId: owner.id, merchantId: registration.merchant.id, buyerId: buyer.id, template: "payment_reminder" as const, provider: "mock", idempotencyKey: `seller-follow-up:${registration.merchant.id}:${buyer.id}:payment_reminder`, traceId: "trace-follow-up-1" };
    const results = await Promise.all(Array.from({ length: 6 }, () => queueSellerCustomerFollowUpAction(db, input)));
    assert.equal(new Set(results.map((result) => result.fact.commandId)).size, 1);
    assert.equal(results.filter((result) => !result.replayed).length, 1);
    assert.equal(results[0]?.fact.deliveryState, "queued");
    assert.equal(results[0]?.fact.unrelatedBuyerSessionCreated, false);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE aggregate_id = $1", [`${registration.merchant.id}:${buyer.id}`]))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM chat_sessions WHERE user_id = $1", [buyer.id]))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts WHERE action_type = 'seller_customer_follow_up'", []))?.count, 1);
    const claimed = await claimNextOutboxCommand(db, "seller-follow-up-worker", { now: new Date().toISOString() });
    assert.equal(claimed?.id, results[0]?.fact.commandId);
    const delivered = await deliverWhatsAppOutboxCommand(db, claimed as Parameters<typeof deliverWhatsAppOutboxCommand>[1] & { payload: WhatsAppSendCommandPayload }, mockWhatsAppProvider);
    const completed = await completeOutboxCommand(db, claimed!.id, delivered);
    assert.equal(completed.status, "completed");
    assert.ok(completed.providerReference);
    const deliveredFact = await sellerCustomerFollowUpDeliveryStatus(db, input);
    assert.equal(deliveredFact.deliveryState, "delivered");
    assert.match(deliveredFact.providerReferenceDigest ?? "", /^[0-9a-f]{64}$/);
    const deliveredComposition = composeGroundedSellerActionResponse({ purpose: "seller_customer_follow_up_delivered", tool: "queue_seller_customer_follow_up", fact: deliveredFact, body: "The provider has confirmed delivery." });
    assert.deepEqual({ recovery: deliveredComposition.recovery, nextStep: deliveredComposition.nextStep, surface: deliveredComposition.surface }, { recovery: "none", nextStep: "review_seller_customer", surface: "text" });
    const ambiguous = await queueSellerCustomerFollowUpAction(db, { ...input, template: "thank_you", idempotencyKey: `seller-follow-up:${registration.merchant.id}:${buyer.id}:thank_you` });
    const ambiguousClaim = await claimNextOutboxCommand(db, "seller-follow-up-worker", { now: new Date().toISOString() });
    assert.equal(ambiguousClaim?.id, ambiguous.fact.commandId);
    await failOutboxCommand(db, ambiguousClaim!, new AmbiguousProviderError("Meta timed out after accepting the send"));
    const reconciling = await getOutboxCommand(db, ambiguous.fact.commandId);
    assert.equal(reconciling.status, "reconciling");
    const reconcilingFact = await sellerCustomerFollowUpDeliveryStatus(db, { ...input, template: "thank_you" });
    assert.equal(reconcilingFact.deliveryState, "reconciling");
    assert.equal(composeGroundedSellerActionResponse({ purpose: "seller_customer_follow_up_reconciling", tool: "queue_seller_customer_follow_up", fact: reconcilingFact, body: "Delivery confirmation is still reconciling." }).recovery, "wait_for_provider_confirmation");
    assert.equal(reconciling.reconciliationStatus, "pending");
    await assert.rejects(queueSellerCustomerFollowUpAction(db, { ...input, actorUserId: otherOwner.id }), /current merchant owner/i);
    await assert.rejects(queueSellerCustomerFollowUpAction(db, { ...input, buyerId: outsider.id, idempotencyKey: `seller-follow-up:${registration.merchant.id}:${outsider.id}:payment_reminder` }), /order history/i);
    await assert.rejects(queueSellerCustomerFollowUpAction(db, { ...input, template: "freeform" as never, idempotencyKey: "seller-follow-up-freeform" }), /approved template/i);
    await setBuyerNotificationConsent(db, { buyerId: buyer.id, purpose: "restock_alert", granted: false, templateName: "seller-fresh-stock", templateVersion: "v1" });
    await assert.rejects(
      queueSellerCustomerFollowUpAction(db, { ...input, template: "fresh_stock", idempotencyKey: `seller-follow-up:${registration.merchant.id}:${buyer.id}:fresh_stock` }),
      /opted out of follow-up messages/i,
    );
    const fact = results[0]!.fact;
    const authorityBinding = replayAuthority("follow-up-session", owner.id, "buyer", buyer.id);
    const replay = replayFrozenSellerAction({ production: { version: "neo-seller-action-replay-v1", tool: "queue_seller_customer_follow_up", idempotencyKey: input.idempotencyKey, authorization: fact.authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult: structuredClone(fact), groundedResultDigest: sellerActionResultDigest(fact) }, candidate: { tool: "queue_seller_customer_follow_up", idempotencyKey: input.idempotencyKey, authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding) } });
    assert.deepEqual(replay.effects, { databaseReads: 0, databaseWrites: 0, providerCalls: 0 });
    const composition = composeGroundedSellerActionResponse({ purpose: "seller_customer_follow_up_queued", tool: "queue_seller_customer_follow_up", fact, body: "Follow-up queued. Delivery is not confirmed yet." });
    assert.equal(composition.purpose, "seller_customer_follow_up_queued");
    assert.match(composition.body, /not confirmed/i);
  } finally { await db.close(); }
});

test("protected verification handoff requires current ownership and consent, exposes no secrets, and replays without effects", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348050000155", roles: ["merchant_owner"] });
    const other = await createUser(db, { phoneNumber: "+2348050000165", roles: ["merchant_owner"] });
    const registration = await registerSellerWorkspaceAction(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, idempotencyKey: `seller-workspace:${owner.id}` });
    const input = { actorUserId: owner.id, merchantId: registration.merchant.id, storeId: registration.store.id, explicitConsent: true as const, idempotencyKey: "protected-handoff-1", transfersEnabled: false };
    const results = await Promise.all(Array.from({ length: 6 }, () => openSellerProtectedHandoffAction(db, input)));
    assert.equal(results.filter((result) => !result.replayed).length, 1);
    assert.equal(results[0]?.merchant.verificationStatus, "pending");
    assert.equal(results[0]?.fact.actionKey, input.idempotencyKey);
    assert.equal(results[0]?.fact.explicitConsent, true);
    assert.equal(results[0]?.fact.secretsAcceptedInChat, false);
    assert.equal(results[0]?.fact.providerContacted, false);
    assert.equal(results[0]?.fact.moneyMoved, false);
    assert.equal(results[0]?.fact.sandboxSuccessTreatedAsLive, false);
    assert.equal(results[0]?.fact.scope, "protected_identity_and_payout");
    assert.equal(results[0]?.fact.eligibility.status, "not_started");
    assert.deepEqual(results[0]?.fact.ledger, { currency: "NGN", heldBalance: 0, availableBalance: 0 });
    assert.deepEqual(results[0]?.fact.transfer, { confirmationRequired: true, killSwitchEnabled: false, latestStatus: "not_started", reconciliationRequired: false });
    assert.equal(results[0]?.fact.protectedDestinations.identityVerification, "/seller/payout-verification");
    assert.doesNotMatch(JSON.stringify(results[0]?.fact), /nin|bvn|account.number|otp|token/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_action_receipts WHERE action_type = 'seller_protected_handoff'", []))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_verification_attempts", []))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_recipients", []))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payout_transfer_attempts", []))?.count, 0);
    await assert.rejects(openSellerProtectedHandoffAction(db, { ...input, actorUserId: other.id, idempotencyKey: "protected-wrong-owner" }), /current merchant owner/i);
    await assert.rejects(openSellerProtectedHandoffAction(db, { ...input, explicitConsent: false as never, idempotencyKey: "protected-no-consent" }), /explicit seller consent/i);
    const fact = results[0]!.fact;
    const authorityBinding = replayAuthority("protected-session", owner.id, "merchant", registration.merchant.id);
    const replay = replayFrozenSellerAction({ production: { version: "neo-seller-action-replay-v1", tool: "open_seller_protected_handoff", idempotencyKey: input.idempotencyKey, authorization: fact.authorization, authorityBinding, authorityDigest: sellerReplayAuthorityDigest(authorityBinding), result: fact, resultDigest: sellerActionResultDigest(fact), groundedResult: structuredClone(fact), groundedResultDigest: sellerActionResultDigest(fact) }, candidate: { tool: "open_seller_protected_handoff", idempotencyKey: input.idempotencyKey, authorityBinding: structuredClone(authorityBinding), authorityDigest: sellerReplayAuthorityDigest(authorityBinding) } });
    assert.deepEqual(replay.effects, { databaseReads: 0, databaseWrites: 0, providerCalls: 0 });
    const composition = composeGroundedSellerActionResponse({ purpose: "seller_protected_handoff_ready", tool: "open_seller_protected_handoff", fact, body: "Continue securely. No provider was contacted and no money moved." });
    assert.equal(composition.purpose, "seller_protected_handoff_ready");
  } finally { await db.close(); }
});

async function paidStagingOrder(db: AppDatabase, suffix: string, ownerPhone: string, buyerPhone: string) {
  const owner = await createUser(db, { phoneNumber: ownerPhone, roles: ["merchant_owner"] });
  const buyer = await createUser(db, { phoneNumber: buyerPhone, roles: ["buyer"] });
  const pickup = await createAddress(db, { userId: owner.id, recipientName: "Seller", phoneNumber: owner.phoneNumber, line1: "1 Seller Road", city: "Lagos", state: "Lagos" });
  const delivery = await createAddress(db, { userId: buyer.id, recipientName: "Buyer", phoneNumber: buyer.phoneNumber, line1: "2 Buyer Road", city: "Lagos", state: "Lagos" });
  const registration = await registerSellerWorkspaceAction(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, idempotencyKey: `seller-workspace:${owner.id}` });
  await db.execute("UPDATE merchants SET pickup_address_id = $1 WHERE id = $2", [pickup.id, registration.merchant.id]);
  const listing = await publishSellerProductAction(db, await durableProductInput(db, { actorUserId: owner.id, actorPhoneNumber: owner.phoneNumber, merchantId: registration.merchant.id, storeId: registration.store.id, checkpointId: suffix, draft: { title: `Staging ${suffix} item`, category: "general", description: "Staging fixture", price: 1200000, stock: 5 } }));
  const order = await createOrderFromVariant(db, { buyerId: buyer.id, merchantId: registration.merchant.id, storeId: registration.store.id, productVariantId: listing.variant.id, quantity: 1, deliveryAddressId: delivery.id, actor: { actorType: "user", actorId: buyer.id } });
  const payment = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
  await processPaymentWebhook(db, { payload: { eventId: `${suffix}-payment`, providerReference: payment.providerReference, status: "confirmed", confirmedAt: new Date().toISOString() } });
  const merchant = await merchantForOwner(db, owner.id);
  assert.ok(merchant?.pickupAddressId);
  return { owner, merchant, order };
}

const stagingSeller = { APP_ENV: "staging", AUTOMATED_COMMERCE_WRITES_ENABLED: true, CLOSED_BETA_PROVIDER_WRITES_ENABLED: true } as RuntimeEnv;
const approvedStagingSeller = (phone: string) => ({ ...stagingSeller, CLOSED_BETA_PHONE_NUMBERS: [phone], STAGING_ALLOWED_RECIPIENT_PHONES: [phone] }) as RuntimeEnv;

test("WhatsApp seller fulfilment refuses staging writes before any receipt, order change, or courier command unless the seller is an approved tester", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { owner, merchant, order } = await paidStagingOrder(db, "staging-gate", "+2348050000066", "+2348050000076");
    const refusals: Array<[RuntimeEnv, RegExp]> = [
      [{ ...stagingSeller, CLOSED_BETA_PROVIDER_WRITES_ENABLED: false, CLOSED_BETA_PHONE_NUMBERS: [owner.phoneNumber], STAGING_ALLOWED_RECIPIENT_PHONES: [owner.phoneNumber] }, /writes are disabled/],
      [{ ...stagingSeller, AUTOMATED_COMMERCE_WRITES_ENABLED: false, CLOSED_BETA_PHONE_NUMBERS: [owner.phoneNumber], STAGING_ALLOWED_RECIPIENT_PHONES: [owner.phoneNumber] }, /writes are disabled/],
      [{ ...stagingSeller, CLOSED_BETA_PHONE_NUMBERS: [owner.phoneNumber] }, /approved WhatsApp testers/],
      [{ ...stagingSeller, STAGING_ALLOWED_RECIPIENT_PHONES: [owner.phoneNumber] }, /approved WhatsApp testers/],
    ];
    const rows = async () => await db.queryOne(`SELECT (SELECT jsonb_agg(o ORDER BY id) FROM orders o) AS orders,
      (SELECT COUNT(*)::int FROM outbox_commands WHERE command_type LIKE 'logistics_%') AS logistics,
      (SELECT COUNT(*)::int FROM conversation_action_receipts) AS receipts, (SELECT COUNT(*)::int FROM shipment_quotes) AS quotes`);
    let quoteCalls = 0;
    const logisticsProvider = { ...mockLogisticsProvider, quoteShipment(...args: Parameters<typeof mockLogisticsProvider.quoteShipment>) { quoteCalls += 1; return mockLogisticsProvider.quoteShipment(...args); } };
    const act = (action: "confirm_stock" | "mark_preparing" | "mark_ready" | "request_dispatch", expectedOrderStatus: string, stagingCommerceEnv: RuntimeEnv) => executeSellerOrderFulfilmentAction(db, {
      actorUserId: owner.id, merchantId: merchant.id, orderId: order.id, action, expectedOrderStatus,
      idempotencyKey: `staging-gate:${action}`, logisticsProvider, stagingCommerceEnv,
    });

    const paid = await rows();
    for (const [env, reason] of refusals) {
      await assert.rejects(act("confirm_stock", "paid", env), reason);
      assert.deepEqual(await rows(), paid);
    }
    for (const [action, status] of [["confirm_stock", "paid"], ["mark_preparing", "accepted"], ["mark_ready", "preparing"]] as const) {
      await act(action, status, approvedStagingSeller(owner.phoneNumber));
    }
    assert.equal((await getOrder(db, order.id)).status, "ready_for_dispatch");
    const ready = await rows();
    for (const [env, reason] of refusals) {
      await assert.rejects(act("request_dispatch", "ready_for_dispatch", env), reason);
      assert.deepEqual(await rows(), ready);
    }
    assert.equal(quoteCalls, 0);

    const approved = await act("request_dispatch", "ready_for_dispatch", approvedStagingSeller(owner.phoneNumber));
    assert.equal(approved.fact.providerOutcome, "queued");
    assert.ok(approved.fact.providerCommandId);
    assert.equal(quoteCalls, 0, "staging dispatch is queued for the worker, never called inline");
    const after = await rows() as { logistics: number; receipts: number; quotes: number };
    assert.deepEqual({ logistics: after.logistics, receipts: after.receipts, quotes: after.quotes }, { logistics: 1, receipts: (ready as { receipts: number }).receipts + 1, quotes: 0 });
  } finally {
    await db.close();
  }
});

test("staging seller re-quote retires an unresolved quote dead letter for the whole order, reuses an in-flight attempt, and converges concurrent retries", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { owner, merchant, order } = await paidStagingOrder(db, "staging-requote", "+2348050000067", "+2348050000077");
    for (const status of ["accepted", "preparing", "ready_for_dispatch"] as const) {
      await db.execute("UPDATE orders SET status = $1 WHERE id = $2", [status, order.id]);
    }
    const stagingCommerceEnv = approvedStagingSeller(owner.phoneNumber);
    const requestQuote = async () => await applySellerOrderAction(db, {
      merchant, user: owner, order: await getOrder(db, order.id), intent: "request_dispatch", stagingCommerceEnv, logisticsProvider: mockLogisticsProvider,
    });
    const requestConcurrently = async () => {
      const results = await Promise.allSettled([requestQuote(), requestQuote(), requestQuote()]);
      assert.deepEqual(results.map((result) => result.status === "fulfilled" ? "ok" : String(result.reason)), ["ok", "ok", "ok"]);
    };
    const commands = async () => (await db.query<{ idempotency_key: string; status: string }>(
      "SELECT idempotency_key, status FROM outbox_commands WHERE command_type = 'logistics_quote' AND aggregate_id = $1 ORDER BY ordering_sequence",
      [order.id],
    )).map((row) => ({ key: row.idempotency_key.replace(`logistics_quote:seller-order:${order.id}:quote:`, ""), status: row.status }));
    const audits = async (action: string, id: string) => (await db.queryOne<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM audit_logs WHERE action = $1 AND entity_id = $2 AND actor_id = $3",
      [action, id, owner.id],
    ))?.count;
    const claimQuote = async () => {
      for (;;) {
        const claimed = await claimNextOutboxCommand(db, "staging-requote-worker", { now: new Date().toISOString() });
        assert.ok(claimed, "a logistics quote command is queued");
        if (claimed.commandType === "logistics_quote") return claimed as Parameters<typeof deliverShipmentQuoteCommand>[1];
        await completeOutboxCommand(db, claimed.id, {});
      }
    };
    const deliverQuote = async () => {
      const claimed = await claimQuote();
      const quote = await deliverShipmentQuoteCommand(db, claimed, mockLogisticsProvider);
      await completeOutboxCommand(db, claimed.id, quote);
      assert.equal((await latestPendingShipmentQuote(db, order.id))?.id, quote.response.id);
      return quote.response;
    };

    await requestConcurrently();
    await requestQuote();
    assert.deepEqual(await commands(), [{ key: "attempt:1", status: "pending" }], "a pending quote request is idempotent, including concurrent requests");

    const failed = await failOutboxCommand(db, await claimQuote(), new Error("Courier sandbox rejected the quote request."));
    assert.equal(failed.status, "dead_letter");
    await requestConcurrently();
    assert.deepEqual(await commands(), [{ key: "attempt:1", status: "cancelled" }, { key: "attempt:2", status: "pending" }],
      "concurrent retries after a terminal failure retire the dead letter once and open exactly one new attempt");
    assert.equal(await audits("outbox.cancelled", failed.id), 1);
    assert.equal(await audits("outbox.replayed", failed.id), 0, "the dead letter's stale payload is never replayed");
    const firstQuote = await deliverQuote();

    await db.execute("UPDATE shipment_quotes SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 60_000).toISOString(), firstQuote.id]);
    await requestConcurrently();
    assert.deepEqual((await commands()).slice(2), [{ key: "attempt:3", status: "pending" }],
      "a completed attempt does not block a fresh one, and concurrent requests converge on it");

    const ambiguous = await failOutboxCommand(db, await claimQuote(), new AmbiguousProviderError("Courier quote timed out after an unknown provider outcome."));
    assert.equal(ambiguous.status, "reconciling");
    await requestQuote();
    assert.equal((await commands()).length, 3, "an attempt awaiting reconciliation is still in flight");
    await resolveOutboxReconciliation(db, ambiguous.id, { outcome: "failed", actor: { actorType: "system", actorId: "staging-requote-reconciler" }, note: "Courier confirmed no quote exists." });
    await requestQuote();
    await requestQuote();
    assert.deepEqual((await commands()).slice(2), [{ key: "attempt:3", status: "dead_letter" }, { key: "attempt:4", status: "pending" }],
      "a reconciled failure no longer blocks the order, so it is left alone and exactly one new attempt opens");
    assert.equal(await audits("outbox.cancelled", ambiguous.id), 0);
    await deliverQuote();

    const whatsappQuote = await queueShipmentQuote(db, {
      orderId: order.id, pickupAddressId: merchant.pickupAddressId!, deliveryAddressId: order.deliveryAddressId!, actor: { actorType: "user", actorId: owner.id },
      provider: mockLogisticsProvider, idempotencyKey: `whatsapp-turn:${order.id}:quote`, traceId: "staging-requote-whatsapp-turn",
    });
    const whatsappDeadLetter = await failOutboxCommand(db, await claimQuote(), new Error("Courier sandbox rejected the quote request."));
    assert.equal(whatsappDeadLetter.id, whatsappQuote.id);
    await requestQuote();
    assert.equal((await getOutboxCommand(db, whatsappQuote.id)).status, "cancelled", "a quote dead letter from another path blocks the same order, so it is retired too");
    assert.equal(await audits("outbox.cancelled", whatsappQuote.id), 1);
    assert.equal((await claimQuote()).idempotencyKey, `logistics_quote:seller-order:${order.id}:quote:attempt:5`);
  } finally {
    await db.close();
  }
});

test("staging seller re-quote after a failed fresh quote unblocks the order and quotes the corrected pickup address", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const { owner, merchant, order } = await paidStagingOrder(db, "staging-requote-expired", "+2348050000068", "+2348050000078");
    for (const status of ["accepted", "preparing", "ready_for_dispatch"] as const) {
      await db.execute("UPDATE orders SET status = $1 WHERE id = $2", [status, order.id]);
    }
    const stagingCommerceEnv = approvedStagingSeller(owner.phoneNumber);
    let courierDown = false;
    const quotedPickups: string[] = [];
    const courier = {
      ...mockLogisticsProvider,
      quoteShipment(...args: Parameters<typeof mockLogisticsProvider.quoteShipment>) {
        quotedPickups.push(args[0].pickup.id);
        if (courierDown) throw new Error("Courier sandbox rejected the quote request.");
        return mockLogisticsProvider.quoteShipment(...args);
      },
    };
    const requestQuote = async () => await applySellerOrderAction(db, {
      merchant: (await merchantForOwner(db, owner.id))!, user: owner, order: await getOrder(db, order.id),
      intent: "request_dispatch", stagingCommerceEnv, logisticsProvider: courier,
    });
    const runWorker = async () => {
      const quoteStatuses: string[] = [];
      for (;;) {
        const { outbox } = await runDurableWorkerOnce(db, {
          inbox: () => undefined,
          outbox: async (command) => command.commandType === "logistics_quote"
            ? await deliverShipmentQuoteCommand(db, command as Parameters<typeof deliverShipmentQuoteCommand>[1], courier)
            : undefined,
        }, { workerId: "staging-requote-worker" });
        if (!outbox) return quoteStatuses;
        if (outbox.commandType === "logistics_quote") quoteStatuses.push(outbox.status);
      }
    };

    await requestQuote();
    assert.deepEqual(await runWorker(), ["completed"]);
    const firstQuote = await latestPendingShipmentQuote(db, order.id);
    assert.equal(firstQuote?.pickupAddressId, merchant.pickupAddressId);

    // The quote passes its TTL. Nothing sweeps it, so it is still recorded as pending until the next quote request.
    await db.execute("UPDATE shipment_quotes SET expires_at = $1 WHERE id = $2", [new Date(Date.now() - 60_000).toISOString(), firstQuote!.id]);
    courierDown = true;
    await requestQuote();
    assert.deepEqual(await runWorker(), ["dead_letter"], "the courier rejected the fresh quote");
    assert.equal((await latestPendingShipmentQuote(db, order.id))?.id, undefined, "the failed fresh quote expired the out-of-date quote before calling the courier");
    const deadLetter = await db.queryOne<{ id: string }>(
      "SELECT id FROM outbox_commands WHERE command_type = 'logistics_quote' AND aggregate_id = $1 AND status = 'dead_letter'", [order.id]);
    assert.ok(deadLetter);
    assert.equal((await getOutboxCommand<{ pickupAddressId: string }>(db, deadLetter.id)).payload.pickupAddressId, merchant.pickupAddressId);

    const corrected = await setMerchantPickupAddress(db, {
      actorUserId: owner.id, merchantId: merchant.id, recipientName: "Seller", phoneNumber: owner.phoneNumber, line1: "9 Corrected Road", city: "Lagos", state: "Lagos",
    });
    assert.notEqual(corrected.address.id, merchant.pickupAddressId);
    courierDown = false;
    await requestQuote();
    await requestQuote();
    const pending = await db.query<{ id: string }>(
      "SELECT id FROM outbox_commands WHERE command_type = 'logistics_quote' AND aggregate_id = $1 AND status = 'pending'", [order.id]);
    assert.equal(pending.length, 1, "repeated retries while the fresh attempt is pending stay idempotent");
    assert.equal((await getOutboxCommand<{ pickupAddressId: string }>(db, pending[0]!.id)).payload.pickupAddressId, corrected.address.id,
      "the retry carries the corrected pickup address, not the dead letter's stale payload");

    assert.deepEqual(await runWorker(), ["completed"], "the retry is claimable: no unresolved quote dead letter blocks the order");
    const finalQuote = await latestPendingShipmentQuote(db, order.id);
    assert.ok(finalQuote, "the seller ends up with a quote");
    assert.equal(finalQuote.pickupAddressId, corrected.address.id);
    assert.equal(quotedPickups.at(-1), corrected.address.id);
    assert.equal((await getOutboxCommand(db, deadLetter.id)).status, "cancelled");
    assert.equal((await db.queryOne<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM audit_logs WHERE action = 'outbox.cancelled' AND entity_id = $1 AND actor_type = 'user' AND actor_id = $2",
      [deadLetter.id, owner.id],
    ))?.count, 1, "the retired dead letter is audited with the seller as actor");
  } finally {
    await db.close();
  }
});
