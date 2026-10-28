import assert from "node:assert/strict";
import test from "node:test";

import { createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { COMMERCE_CONVERSATION_TOOL_REGISTRATION } from "../src/commerce/commerce-conversation-tools";
import {
  COMMERCE_SELLER_READ_RUNTIME,
  type CommerceSellerReadContext,
} from "../src/commerce/commerce-conversation-seller-reads";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { executeDomainReadStep } from "../src/shared/platform/domain-reads";
import { compileDomainToolPlan } from "../src/shared/platform/domain-tools";
import type { ConversationToolName } from "../src/shared/conversation-state";
import { executeConversationReadPlan } from "../src/shared/conversation-plan";

const sellerReads: ConversationToolName[] = [
  "list_seller_catalogue",
  "get_seller_product_draft",
  "get_seller_workspace_status",
  "get_seller_payout_summary",
  "list_seller_customers",
  "get_seller_customer",
  "list_seller_orders",
  "get_seller_order",
];

test("every registered seller read fails closed before Commerce data access without an actor", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const context: CommerceSellerReadContext = { db };
    for (const tool of sellerReads) {
      const step = compileDomainToolPlan(COMMERCE_CONVERSATION_TOOL_REGISTRATION, [tool])
        .find((candidate) => candidate.tool === tool)!;
      const execution = await executeDomainReadStep(COMMERCE_SELLER_READ_RUNTIME, {
        step,
        context,
        previousExecutions: [],
      });
      assert.deepEqual(execution, {
        tool,
        status: "blocked",
        blocker: "verified_seller_actor_required",
      });
    }
  } finally {
    await db.close();
  }
});

test("seller catalogue, workspace, and order-list reads preserve authorization facts and contexts", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const owner = await createUser(db, { phoneNumber: "+2348010000301", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Platform Seller Reads Store",
      category: "electronics",
      whatsappNumber: owner.phoneNumber,
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Platform Seller Reads Store",
      slug: "platform-seller-reads-store",
    });

    const completed = await executeConversationReadPlan(db, {
      requiredTools: ["list_seller_catalogue", "get_seller_workspace_status", "list_seller_orders"],
      actorUserId: owner.id,
    });

    assert.deepEqual(completed.results.map((result) => [result.tool, result.status, result.blocker]), [
      ["list_seller_catalogue", "executed", undefined],
      ["get_seller_workspace_status", "executed", undefined],
      ["list_seller_orders", "executed", undefined],
    ]);
    assert.equal(completed.sellerProductContext?.merchant.id, merchant.id);
    assert.equal(completed.sellerProductContext?.store.id, store.id);
    assert.equal(completed.sellerWorkspaceStatusContext?.fact.authorization.actorUserId, owner.id);
    assert.equal(completed.sellerOrderContext?.list?.orders.length, 0);
    assert.deepEqual(completed.executed, [
      "list_seller_catalogue",
      "get_seller_workspace_status",
      "list_seller_orders",
    ]);
  } finally {
    await db.close();
  }
});
