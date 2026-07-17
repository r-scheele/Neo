import assert from "node:assert/strict";
import test from "node:test";

import { createMerchant, createStore, createUser, merchantForOwner, storeForMerchant } from "../src/commerce";
import { applyBuyerDiscoveryDialoguePolicy, SEMANTIC_TURN_DELTA_VERSION } from "../src/conversation-policy";
import { compileConversationToolPlan } from "../src/conversation-plan";
import { composeGroundedSellerActionResponse } from "../src/conversation-response";
import { emptyCommerceSessionState, type ConversationDecisionTrace } from "../src/conversation-state";
import { openDatabase, runMigrations } from "../src/db";
import {
  registerSellerWorkspaceAction,
  replayFrozenSellerAction,
  sellerActionResultDigest,
  type SellerRegistrationActionFact,
} from "../src/seller-conversation-actions";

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
  const db = openDatabase(":memory:", { sqlitePurpose: "isolated-test", useTestPostgresOverride: false });
  try {
    await runMigrations(db);
    const user = await createUser(db, { phoneNumber: "+2348012345678", roles: ["buyer"] });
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

test("seller registration repairs an interrupted owner workspace without replacing the merchant", async () => {
  const db = openDatabase(":memory:", { sqlitePurpose: "isolated-test", useTestPostgresOverride: false });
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
  const db = openDatabase(":memory:", { sqlitePurpose: "isolated-test", useTestPostgresOverride: false });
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
      idempotencyKey: "shared-workspace-command",
    });
    assert.equal(resumed.fact.outcome, "resumed");
    assert.equal(resumed.merchant.id, merchant.id);

    await assert.rejects(
      registerSellerWorkspaceAction(db, {
        actorUserId: other.id,
        actorPhoneNumber: other.phoneNumber,
        idempotencyKey: "shared-workspace-command",
      }),
      /stale or tampered/i,
    );
    assert.equal(await merchantForOwner(db, other.id), undefined);
  } finally {
    await db.close();
  }
});

test("seller registration rejects canonical-phone drift and rolls merchant creation back with store failure", async () => {
  const db = openDatabase(":memory:", { sqlitePurpose: "isolated-test", useTestPostgresOverride: false });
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

    await db.execute("CREATE TRIGGER fail_registration_store BEFORE INSERT ON stores BEGIN SELECT RAISE(ABORT, 'store write failed'); END");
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
  const db = openDatabase(":memory:", { sqlitePurpose: "isolated-test", useTestPostgresOverride: false });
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
  const replay = replayFrozenSellerAction({
    production: {
      version: "neo-seller-action-replay-v1",
      tool: "create_seller_workspace",
      idempotencyKey: "seller-workspace:owner-1",
      authorization: fact.authorization,
      result: fact,
      resultDigest: sellerActionResultDigest(fact),
    },
    candidate: {
      tool: "create_seller_workspace",
      idempotencyKey: "seller-workspace:owner-1",
      actorUserId: "owner-1",
      subjectId: "owner-1",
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
      result: fact,
      resultDigest: sellerActionResultDigest(fact),
    },
    candidate: { tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-1", actorUserId: "owner-2", subjectId: "owner-1" },
  }), /authority drift/i);
  assert.throws(() => replayFrozenSellerAction({
    production: {
      version: "neo-seller-action-replay-v1",
      tool: "create_seller_workspace",
      idempotencyKey: "seller-workspace:owner-1",
      authorization: fact.authorization,
      result: { ...fact, storeId: "tampered-store" },
      resultDigest: sellerActionResultDigest(fact),
    },
    candidate: { tool: "create_seller_workspace", idempotencyKey: "seller-workspace:owner-1", actorUserId: "owner-1", subjectId: "owner-1" },
  }), /result binding/i);
});
