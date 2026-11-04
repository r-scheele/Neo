import assert from "node:assert/strict";
import test from "node:test";

import { executeConversationReadPlan } from "../src/shared/conversation-plan";
import { openTestDatabase, runMigrations } from "../src/shared/db";

test("buyer read handlers preserve exact missing authorization and reference blockers", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const missing = await executeConversationReadPlan(db, {
      requiredTools: ["get_buyer_saved_cart", "get_buyer_pending_checkout", "get_order_status"],
    });
    assert.deepEqual(missing.results.map((result) => [result.tool, result.status, result.blocker]), [
      ["get_buyer_saved_cart", "blocked", "verified_buyer_actor_required"],
      ["get_buyer_pending_checkout", "blocked", "verified_buyer_checkout_context_required"],
      ["get_order_status", "blocked", "order_reference_required"],
    ]);

    const staleCart = await executeConversationReadPlan(db, {
      requiredTools: ["get_buyer_saved_cart"],
      actorUserId: "buyer-1",
      buyerCheckoutChatSessionId: "session-1",
      buyerCartId: "cart-1",
      buyerCartReferenceStatus: "stale",
    });
    assert.equal(staleCart.results[0]?.blocker, "buyer_cart_reference_stale");
  } finally {
    await db.close();
  }
});

test("buyer pending-checkout read records an authorized not-started fact without writes", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const completed = await executeConversationReadPlan(db, {
      requiredTools: ["get_buyer_pending_checkout"],
      actorUserId: "buyer-1",
      buyerCheckoutChatSessionId: "session-1",
    });
    assert.equal(completed.buyerPendingCheckoutChecked, true);
    assert.deepEqual(completed.results, [{
      tool: "get_buyer_pending_checkout",
      status: "executed",
      result: {
        authorization: {
          kind: "verified_buyer",
          chatSessionId: "session-1",
          actorUserId: "buyer-1",
          subjectBuyerId: "buyer-1",
        },
        state: "not_started",
      },
    }]);
    assert.equal(completed.buyerPendingCheckoutContext, undefined);
  } finally {
    await db.close();
  }
});
