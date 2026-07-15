import assert from "node:assert/strict";
import test from "node:test";

import { compileConversationToolPlan, executeRegisteredConversationAction, mergeRequiredConversationTools } from "../src/conversation-plan";

test("conversation tool compiler expands and orders read dependencies deterministically", () => {
  const plan = compileConversationToolPlan(["search_products", "get_delivery_options", "get_seller_reputation", "get_delivery_options"]);

  assert.deepEqual(plan.map((step) => step.tool), [
    "search_products",
    "get_product_details",
    "check_inventory",
    "get_delivery_options",
    "get_seller_reputation",
  ]);
  assert.deepEqual(plan.filter((step) => step.requested).map((step) => step.tool), ["search_products", "get_delivery_options", "get_seller_reputation"]);
  assert.equal(plan.find((step) => step.tool === "get_delivery_options")?.kind, "read");
});

test("conversation tool compiler labels consequential tools for confirmed action handling", () => {
  const plan = compileConversationToolPlan(["initiate_payment"]);

  assert.equal(plan.at(-1)?.tool, "initiate_payment");
  assert.equal(plan.at(-1)?.kind, "action");
  assert.equal(plan.at(-1)?.authorization, "pending_action");
  assert.equal(plan.at(-1)?.idempotency, "pending_action");
  assert.ok(plan.find((step) => step.tool === "create_order"));
  assert.ok(plan.find((step) => step.tool === "get_delivery_options"));
});

test("order remedies require verified order state and a claimed pending action", () => {
  const cancellation = compileConversationToolPlan(["cancel_order"]);
  const refund = compileConversationToolPlan(["request_refund"]);

  for (const plan of [cancellation, refund]) {
    assert.equal(plan[0]?.tool, "get_order_status");
    assert.equal(plan.at(-1)?.kind, "action");
    assert.equal(plan.at(-1)?.authorization, "pending_action");
    assert.equal(plan.at(-1)?.idempotency, "pending_action");
  }
});

test("backend-required tools supplement planner output without duplicates", () => {
  assert.deepEqual(
    mergeRequiredConversationTools(["search_products", "get_order_status"], ["get_order_status", "record_privacy_request"]),
    ["search_products", "get_order_status", "record_privacy_request"],
  );
});

test("registered actions reject the wrong authorization and require pending-action idempotency", async () => {
  await assert.rejects(
    executeRegisteredConversationAction({
      tool: "create_order",
      authorization: { kind: "verified_identity", actorUserId: "buyer-1", idempotencyKey: "subject-1" },
      execute: async () => ({ id: "order-1" }),
      summarize: () => ({ orderId: "order-1", orderNumber: "NEO-ORDER-1" }),
    }),
    /requires pending_action authorization/,
  );

  await assert.rejects(
    executeRegisteredConversationAction({
      tool: "create_order",
      authorization: {
        kind: "pending_action",
        actorUserId: "buyer-1",
        idempotencyKey: "action-1",
        pendingAction: { id: "action-1", actorUserId: "buyer-1", status: "executing" },
      },
      execute: async () => ({ id: "order-1" }),
      summarize: () => ({ orderId: "order-1", orderNumber: "NEO-ORDER-1" }),
    }),
    /requires a claimed pending action and confirmation event/,
  );
});
