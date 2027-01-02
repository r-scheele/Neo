import "./support/block-network";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { BuyerGroupDealActionError, confirmGroupDealParticipation, stageGroupDealParticipation } from "../src/commerce/buyer-conversation-actions";
import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { compileConversationToolPlan, CONVERSATION_TOOL_REGISTRY_VERSION } from "../src/shared/conversation-plan";
import { DIALOGUE_POLICY_VERSION, SEMANTIC_TURN_DELTA_VERSION } from "../src/shared/conversation-policy";
import { reexecuteConversationReplayTrace } from "../src/shared/conversation-replay-runtime";
import { createConversationActionReplayBinding, createConversationReplayEnvelope, CONVERSATION_CONTEXT_SCHEMA_VERSION, CONVERSATION_REPLAY_SCHEMA_VERSION, CONVERSATION_RUNTIME_VERSION } from "../src/shared/conversation-replay";
import { GROUNDED_RESPONSE_COMPOSER_VERSION } from "../src/shared/conversation-response";
import { emptyCommerceSessionState } from "../src/shared/conversation-state";
import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createGroupDeal } from "../src/commerce/group-deals";
import { getPendingAction, PendingActionError } from "../src/shared/pending-actions";
import { createConversationDecisionTrace } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { type ConversationPlan } from "../src/shared/commerce-conversation-contracts";

const ACTION_REPLAY_ATTESTATION_KEY = "buyer-action-replay-test-key";

test("confirmed group-deal participation is buyer-bound, idempotent, and truthful before and after conversion", async () => {
  await withDb(async (db) => {
    const fixture = await groupDealFixture(db);
    const firstBuyer = await buyerSession(db, "+2348096000001", "group-session-1");
    const staged = await stageGroupDealParticipation(db, {
      chatSessionId: firstBuyer.sessionId,
      actorUserId: firstBuyer.id,
      buyerId: firstBuyer.id,
      code: fixture.code,
      stagedAddress: address(firstBuyer.phoneNumber),
      now: new Date("2026-07-17T10:00:00.000Z"),
    });
    assert.equal(staged.action.actionType, "join_group_deal");
    assert.equal(staged.response.purpose, "group_deal_participation_confirmation");
    assert.equal(await count(db, "group_deal_participants"), 0);
    assert.equal(await count(db, "orders"), 0);
    assert.equal(await count(db, "payments"), 0);

    const wrongBuyer = await createUser(db, { phoneNumber: "+2348096000099", roles: ["buyer"] });
    await assert.rejects(
      () => confirmGroupDealParticipation(db, {
        actionId: staged.action.id,
        chatSessionId: firstBuyer.sessionId,
        actorUserId: wrongBuyer.id,
        payloadDigest: staged.action.payloadDigest,
        confirmationEventId: "wrong-buyer",
        automatedCommerceWritesEnabled: true,
        now: new Date("2026-07-17T10:01:00.000Z"),
      }),
      (error) => error instanceof PendingActionError && error.code === "wrong_actor",
    );

    const first = await confirmGroupDealParticipation(db, {
      actionId: staged.action.id,
      chatSessionId: firstBuyer.sessionId,
      actorUserId: firstBuyer.id,
      payloadDigest: staged.action.payloadDigest,
      confirmationEventId: "confirm-first",
      automatedCommerceWritesEnabled: true,
      now: new Date("2026-07-17T10:01:00.000Z"),
    });
    assert.equal(first.fact.conversion.state, "threshold_not_met");
    assert.equal(first.result.order, undefined);
    assert.match(first.response.body, /before any order exists/i);
    assert.equal(await count(db, "group_deal_participants"), 1);
    assert.equal(await count(db, "orders"), 0);
    assert.equal(await count(db, "payments"), 0);
    await assert.rejects(
      () => confirmGroupDealParticipation(db, {
        actionId: staged.action.id,
        chatSessionId: firstBuyer.sessionId,
        actorUserId: firstBuyer.id,
        payloadDigest: staged.action.payloadDigest,
        confirmationEventId: "replay-first",
        automatedCommerceWritesEnabled: true,
      }),
      (error) => error instanceof PendingActionError && error.code === "not_open",
    );
    await assert.rejects(
      () => stageGroupDealParticipation(db, {
        chatSessionId: firstBuyer.sessionId,
        actorUserId: firstBuyer.id,
        buyerId: firstBuyer.id,
        code: fixture.code,
        stagedAddress: address(firstBuyer.phoneNumber),
      }),
      /already joined/i,
    );

    const secondBuyer = await buyerSession(db, "+2348096000002", "group-session-2");
    const secondStaged = await stageGroupDealParticipation(db, {
      chatSessionId: secondBuyer.sessionId,
      actorUserId: secondBuyer.id,
      buyerId: secondBuyer.id,
      code: fixture.code,
      stagedAddress: address(secondBuyer.phoneNumber),
      now: new Date("2026-07-17T10:02:00.000Z"),
    });
    const concurrent = await Promise.allSettled([
      confirmGroupDealParticipation(db, {
        actionId: secondStaged.action.id,
        chatSessionId: secondBuyer.sessionId,
        actorUserId: secondBuyer.id,
        payloadDigest: secondStaged.action.payloadDigest,
        confirmationEventId: "confirm-second-a",
        automatedCommerceWritesEnabled: true,
        now: new Date("2026-07-17T10:03:00.000Z"),
      }),
      confirmGroupDealParticipation(db, {
        actionId: secondStaged.action.id,
        chatSessionId: secondBuyer.sessionId,
        actorUserId: secondBuyer.id,
        payloadDigest: secondStaged.action.payloadDigest,
        confirmationEventId: "confirm-second-b",
        automatedCommerceWritesEnabled: true,
        now: new Date("2026-07-17T10:03:00.000Z"),
      }),
    ]);
    assert.equal(concurrent.filter((result) => result.status === "fulfilled").length, 1);
    const converted = concurrent.find((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof confirmGroupDealParticipation>>> => result.status === "fulfilled")!.value;
    assert.equal(converted.fact.conversion.state, "order_committed");
    assert.ok(converted.fact.conversion.orderId);
    assert.match(converted.response.body, /order .* was committed/i);
    assert.equal(await count(db, "group_deal_participants"), 2);
    assert.equal(await count(db, "orders"), 2);
    assert.equal(await count(db, "payments"), 0);
  });
});

test("group-deal confirmation fails closed on stale price, stock, deadline, and action state", async () => {
  await withDb(async (db) => {
    const fixture = await groupDealFixture(db);
    const buyer = await buyerSession(db, "+2348096000010", "group-session-stale");
    const staged = await stageGroupDealParticipation(db, {
      chatSessionId: buyer.sessionId,
      actorUserId: buyer.id,
      buyerId: buyer.id,
      code: fixture.code,
      stagedAddress: address(buyer.phoneNumber),
      now: new Date("2026-07-17T10:00:00.000Z"),
    });
    await db.execute("UPDATE product_variants SET price = price + 100, updated_at = $1 WHERE id = $2", ["2026-07-17T10:01:00.000Z", fixture.variantId]);
    await assert.rejects(() => confirmGroupDealParticipation(db, {
      actionId: staged.action.id,
      chatSessionId: buyer.sessionId,
      actorUserId: buyer.id,
      payloadDigest: staged.action.payloadDigest,
      confirmationEventId: "stale-price",
      automatedCommerceWritesEnabled: true,
      now: new Date("2026-07-17T10:02:00.000Z"),
    }), /price|changed/i);
    assert.equal((await getPendingAction(db, staged.action.id)).status, "invalidated");
    assert.equal(await count(db, "addresses", "WHERE user_id = $1", [buyer.id]), 0);
    assert.equal(await count(db, "group_deal_participants"), 0);
    assert.equal(await count(db, "orders"), 0);

    await db.execute("UPDATE product_variants SET price = $1, quantity_available = 0, updated_at = $2 WHERE id = $3", [fixture.regularPrice, "2026-07-17T10:03:00.000Z", fixture.variantId]);
    await assert.rejects(() => stageGroupDealParticipation(db, {
      chatSessionId: buyer.sessionId,
      actorUserId: buyer.id,
      buyerId: buyer.id,
      code: fixture.code,
      stagedAddress: address(buyer.phoneNumber),
    }), /stock/i);
    await db.execute("UPDATE product_variants SET quantity_available = 5 WHERE id = $1", [fixture.variantId]);
    await db.execute("UPDATE group_deals SET deadline_at = $1 WHERE id = $2", ["2020-01-01T00:00:00.000Z", fixture.dealId]);
    await assert.rejects(() => stageGroupDealParticipation(db, {
      chatSessionId: buyer.sessionId,
      actorUserId: buyer.id,
      buyerId: buyer.id,
      code: fixture.code,
      stagedAddress: address(buyer.phoneNumber),
    }), /no longer accepting/i);
  });
});

test("group-deal confirmation kill switch leaves the bound action pending with zero commerce writes", async () => {
  await withDb(async (db) => {
    const fixture = await groupDealFixture(db);
    const buyer = await buyerSession(db, "+2348096000011", "group-session-paused");
    const staged = await stageGroupDealParticipation(db, {
      chatSessionId: buyer.sessionId,
      actorUserId: buyer.id,
      buyerId: buyer.id,
      code: fixture.code,
      stagedAddress: address(buyer.phoneNumber),
      now: new Date("2026-07-17T10:00:00.000Z"),
    });
    const before = await sideEffects(db);

    await assert.rejects(
      () => confirmGroupDealParticipation(db, {
        actionId: staged.action.id,
        chatSessionId: buyer.sessionId,
        actorUserId: buyer.id,
        payloadDigest: staged.action.payloadDigest,
        confirmationEventId: "paused-confirmation",
        automatedCommerceWritesEnabled: false,
        now: new Date("2026-07-17T10:01:00.000Z"),
      }),
      (error) => error instanceof BuyerGroupDealActionError && error.code === "writes_disabled",
    );

    const pending = await getPendingAction(db, staged.action.id);
    assert.equal(pending.status, "awaiting_confirmation");
    assert.equal(pending.confirmationEventId, undefined);
    assert.deepEqual(await sideEffects(db), before);
  });
});

test("offline candidate replay validates frozen participation authority without any database or provider effect", async () => {
  await withDb(async (db) => {
    const fixture = await groupDealFixture(db);
    const buyer = await buyerSession(db, "+2348096000020", "group-session-replay");
    const staged = await stageGroupDealParticipation(db, {
      chatSessionId: buyer.sessionId,
      actorUserId: buyer.id,
      buyerId: buyer.id,
      code: fixture.code,
      stagedAddress: address(buyer.phoneNumber),
      now: new Date("2026-07-17T10:00:00.000Z"),
    });
    const confirmed = await confirmGroupDealParticipation(db, {
      actionId: staged.action.id,
      chatSessionId: buyer.sessionId,
      actorUserId: buyer.id,
      payloadDigest: staged.action.payloadDigest,
      confirmationEventId: "confirm-replay",
      automatedCommerceWritesEnabled: true,
      now: new Date("2026-07-17T10:01:00.000Z"),
    });
    const before = await sideEffects(db);
    const plan = participationPlan();
    const trace = createConversationDecisionTrace(plan, `confirm_group_deal:${staged.action.id}:${staged.action.payloadDigest}`);
    const state = emptyCommerceSessionState("2026-07-17T10:01:00.000Z");
    const turn = createConversationReplayEnvelope({
      decisionId: trace.id,
      chatSessionId: buyer.sessionId,
      messageEventId: "message-replay",
      createdAt: "2026-07-17T10:01:00.000Z",
      versions: {
        applicationRelease: "production-v1",
        runtime: CONVERSATION_RUNTIME_VERSION,
        context: CONVERSATION_CONTEXT_SCHEMA_VERSION,
        stateSchema: 2,
        plannerProvider: "recorded",
        plannerModel: "recorded",
        plannerPrompt: "recorded-v1",
        plannerSchema: "recorded-v1",
        semanticSchema: SEMANTIC_TURN_DELTA_VERSION,
        dialoguePolicy: DIALOGUE_POLICY_VERSION,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: GROUNDED_RESPONSE_COMPOSER_VERSION,
      },
      context: { message: { body: "Confirm group deal", messageType: "interactive", hasMedia: false, referredProduct: false, catalogueCart: false }, plannerInput: {} },
      planner: { proposedOutput: plan, effectiveOutput: plan },
      decision: { primaryIntent: "buyer_discovery", confidence: 1, trace, previousState: state, nextState: state, failures: [] },
      tools: {
        compiledPlan: compileConversationToolPlan(["join_group_deal"]),
        trace: { results: [confirmed.execution] },
        actionBinding: createConversationActionReplayBinding({
          tool: "buyer_action_set",
          decisionId: trace.id,
          messageEventId: "message-replay",
          chatSessionId: buyer.sessionId,
          sessionUserId: buyer.id,
          actorUserId: buyer.id,
          subjectType: "user",
          subjectId: buyer.id,
          idempotencyKey: `buyer-action-set:${trace.id}`,
          resultIdentity: trace.id,
          resultStatus: "completed",
          resultReference: "join_group_deal",
          result: [{ tool: "join_group_deal", result: confirmed.fact }],
        }, ACTION_REPLAY_ATTESTATION_KEY),
      },
      response: { state: "buyer_group_deal_joined", composition: confirmed.response, message: { messageType: "text", body: confirmed.response.body, hasMedia: false } },
      metrics: { plannerLatencyMs: 0, totalLatencyMs: 0 },
    });
    const candidate = reexecuteConversationReplayTrace({ schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION, chatSessionId: buyer.sessionId, turns: [turn] }, { applicationRelease: "candidate-v1", actionBindingVerificationKey: ACTION_REPLAY_ATTESTATION_KEY });
    assert.equal(candidate.coverage.scope, "grounded_authorization_aware_replay");
    assert.deepEqual({ providerCalls: candidate.coverage.providerCalls, databaseReads: candidate.coverage.databaseReads, databaseWrites: candidate.coverage.databaseWrites }, { providerCalls: 0, databaseReads: 0, databaseWrites: 0 });
    assert.deepEqual(await sideEffects(db), before);

    const tamperedFact = { ...confirmed.fact, authorization: { ...confirmed.fact.authorization, subjectBuyerId: "other-buyer" } };
    const tampered = createConversationReplayEnvelope({
      ...withoutEnvelopeIntegrity(turn),
      tools: { ...turn.tools, trace: { results: [{ ...confirmed.execution, result: tamperedFact }] } },
      response: { ...turn.response, composition: { ...confirmed.response, groundedFacts: [{ source: "tool", sourceId: "join_group_deal", kind: "authorized_group_deal_participation", value: tamperedFact }] } },
    });
    assert.throws(
      () => reexecuteConversationReplayTrace({ schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION, chatSessionId: buyer.sessionId, turns: [tampered] }, { applicationRelease: "candidate-v2", actionBindingVerificationKey: ACTION_REPLAY_ATTESTATION_KEY }),
      /unbound buyer|independently attested buyer action/i,
    );

    const coherentlyTamperedFact = {
      ...confirmed.fact,
      participant: { ...confirmed.fact.participant, participantId: "coherently-tampered-participant" },
    };
    const coherentlyTampered = createConversationReplayEnvelope({
      ...withoutEnvelopeIntegrity(turn),
      tools: { ...turn.tools, trace: { results: [{ ...confirmed.execution, result: coherentlyTamperedFact }] } },
      response: { ...turn.response, composition: { ...confirmed.response, groundedFacts: [{ source: "tool", sourceId: "join_group_deal", kind: "authorized_group_deal_participation", value: coherentlyTamperedFact }] } },
    });
    assert.throws(
      () => reexecuteConversationReplayTrace({ schemaVersion: CONVERSATION_REPLAY_SCHEMA_VERSION, chatSessionId: buyer.sessionId, turns: [coherentlyTampered] }, { applicationRelease: "candidate-v3", actionBindingVerificationKey: ACTION_REPLAY_ATTESTATION_KEY }),
      /independently attested buyer action/i,
    );
  });
});

function participationPlan(): ConversationPlan {
  return {
    intent: "buyer_discovery",
    roleContext: "buyer",
    confidence: 1,
    replyMode: "text",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    language: "en-NG",
    reason: "Confirm one exact group-deal participation action.",
    intents: [{ type: "join_group_deal", confidence: 1 }],
    extractedEntities: {},
    proposedStateChanges: [],
    requiredTools: ["join_group_deal"],
    missingInformation: [],
    requiresConfirmation: true,
    confirmationProvided: true,
    responsePlan: "Report only the committed participant and resulting order evidence.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "continue", type: "buyer_group_deal_participation" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

async function groupDealFixture(db: AppDatabase) {
  const owner = await createUser(db, { phoneNumber: "+2348096000100", roles: ["merchant_owner"] });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Group Seller", category: "home", whatsappNumber: owner.phoneNumber, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Group Seller", slug: `group-${merchant.id}`, status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Group Air Fryer", category: "home", basePrice: 80_000_00 });
  const variant = await createProductVariant(db, { productId: product.id, sku: `GROUP-${product.id}`, name: "6 litre", price: 80_000_00, initialStock: 5 });
  await publishProduct(db, product.id);
  const deal = await createGroupDeal(db, { actor: { actorType: "user", actorId: owner.id }, merchantId: merchant.id, productVariantId: variant.id, threshold: 2, discountedPrice: 65_000_00, deadlineAt: "2099-07-18T10:00:00.000Z", code: `ACTION-${product.id}` });
  return { code: deal.code, dealId: deal.id, variantId: variant.id, regularPrice: deal.regularPrice };
}

async function buyerSession(db: AppDatabase, phoneNumber: string, sessionId: string) {
  const buyer = await createUser(db, { phoneNumber, roles: ["buyer"], name: "Group Buyer" });
  const now = "2026-07-17T10:00:00.000Z";
  await db.execute("INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery', 'buyer_group_deal', NULL, $4, $5)", [sessionId, buyer.id, buyer.phoneNumber, now, now]);
  return { ...buyer, sessionId };
}

function address(phoneNumber: string) {
  return { recipientName: "Group Buyer", phoneNumber, line1: "1 Group Street", city: "Ikeja", state: "Lagos", country: "Nigeria" };
}

async function sideEffects(db: AppDatabase) {
  return {
    participants: await count(db, "group_deal_participants"),
    addresses: await count(db, "addresses"),
    orders: await count(db, "orders"),
    payments: await count(db, "payments"),
    carts: await count(db, "carts"),
    outbox: await count(db, "outbox_commands"),
    audits: await count(db, "audit_logs"),
    reservedInventory: (await db.queryOne<{ total: number }>("SELECT COALESCE(SUM(reserved_quantity), 0) AS total FROM product_variants"))?.total ?? 0,
  };
}

async function count(db: AppDatabase, table: string, suffix = "", params: unknown[] = []): Promise<number> {
  return (await db.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${suffix}`, params))?.count ?? 0;
}

function withoutEnvelopeIntegrity(turn: ReturnType<typeof createConversationReplayEnvelope>) {
  const { schemaVersion: _schemaVersion, integritySha256: _integritySha256, ...input } = turn;
  return input;
}

async function withDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-buyer-group-action-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
