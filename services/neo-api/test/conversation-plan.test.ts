import assert from "node:assert/strict";
import test from "node:test";

import { compileConversationToolPlan, executeRegisteredConversationAction, mergeRequiredConversationTools } from "../src/shared/conversation-plan";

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

test("buyer cart and quote staging are verified idempotent actions distinct from confirmed order and payment", () => {
  const staged = compileConversationToolPlan(["update_buyer_cart", "accept_checkout_quote"]);
  assert.deepEqual(staged.map((step) => step.tool), ["update_buyer_cart", "accept_checkout_quote"]);
  assert.ok(staged.every((step) => step.kind === "action"));
  assert.ok(staged.every((step) => step.authorization === "verified_buyer"));
  assert.ok(staged.every((step) => step.idempotency === "unique_subject"));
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

  const review = compileConversationToolPlan(["create_review"]);
  assert.deepEqual(review.map((step) => step.tool), ["get_order_status", "create_review"]);
  assert.equal(review.at(-1)?.authorization, "verified_buyer");
  assert.equal(review.at(-1)?.idempotency, "unique_subject");

  const returnCase = compileConversationToolPlan(["open_return_case"]);
  assert.deepEqual(returnCase.map((step) => step.tool), ["get_order_status", "open_return_case"]);
  assert.equal(returnCase.at(-1)?.authorization, "verified_buyer");
  assert.equal(returnCase.at(-1)?.idempotency, "unique_subject");
});

test("backend-required tools supplement planner output without duplicates", () => {
  assert.deepEqual(
    mergeRequiredConversationTools(["search_products", "get_order_status"], ["get_order_status", "record_privacy_request"]),
    ["search_products", "get_order_status", "record_privacy_request"],
  );
});

test("seller order reads are isolated verified-seller tools with no action dependencies", () => {
  const plan = compileConversationToolPlan(["list_seller_orders", "get_seller_order"]);

  assert.deepEqual(plan.map((step) => step.tool), ["list_seller_orders", "get_seller_order"]);
  assert.ok(plan.every((step) => step.kind === "read"));
  assert.ok(plan.every((step) => step.authorization === "verified_seller"));
  assert.ok(plan.every((step) => step.idempotency === "read_only"));
  assert.ok(plan.every((step) => step.dependencies.length === 0));
});

test("seller payout summaries are isolated verified-seller reads with no action dependencies", () => {
  const plan = compileConversationToolPlan(["get_seller_payout_summary"]);

  assert.deepEqual(plan.map((step) => step.tool), ["get_seller_payout_summary"]);
  assert.equal(plan[0]?.kind, "read");
  assert.equal(plan[0]?.authorization, "verified_seller");
  assert.equal(plan[0]?.idempotency, "read_only");
  assert.deepEqual(plan[0]?.dependencies, []);
});

test("seller customer list and detail are isolated verified-seller reads", () => {
  const plan = compileConversationToolPlan(["list_seller_customers", "get_seller_customer"]);
  assert.deepEqual(plan.map((step) => step.tool), ["list_seller_customers", "get_seller_customer"]);
  assert.ok(plan.every((step) => step.kind === "read" && step.authorization === "verified_seller" && step.idempotency === "read_only"));
  assert.ok(plan.every((step) => step.dependencies.length === 0));
});

test("seller workspace status is one isolated verified-seller read", () => {
  const plan = compileConversationToolPlan(["get_seller_workspace_status"]);
  assert.deepEqual(plan.map((step) => step.tool), ["get_seller_workspace_status"]);
  assert.equal(plan[0]?.kind, "read");
  assert.equal(plan[0]?.authorization, "verified_seller");
  assert.equal(plan[0]?.idempotency, "read_only");
  assert.deepEqual(plan[0]?.dependencies, []);
});

test("seller catalogue and product draft are isolated verified-seller reads", () => {
  const plan = compileConversationToolPlan(["list_seller_catalogue", "get_seller_product_draft"]);
  assert.deepEqual(plan.map((step) => step.tool), ["list_seller_catalogue", "get_seller_product_draft"]);
  assert.ok(plan.every((step) => step.kind === "read" && step.authorization === "verified_seller" && step.idempotency === "read_only"));
  assert.ok(plan.every((step) => step.dependencies.length === 0));
});

test("buyer saved-cart and pending-checkout recovery are isolated verified-buyer reads", () => {
  const plan = compileConversationToolPlan(["get_buyer_saved_cart", "get_buyer_pending_checkout"]);
  assert.deepEqual(plan.map((step) => step.tool), ["get_buyer_saved_cart", "get_buyer_pending_checkout"]);
  assert.ok(plan.every((step) => step.kind === "read" && step.authorization === "verified_buyer" && step.idempotency === "read_only"));
  assert.ok(plan.every((step) => step.dependencies.length === 0));
});

test("registered actions reject the wrong authorization and require pending-action idempotency", async () => {
  await assert.rejects(
    executeRegisteredConversationAction({
      tool: "create_order",
      authorization: { kind: "verified_identity", chatSessionId: "session-1", sessionUserId: "buyer-1", actorUserId: "buyer-1", subjectUserId: "buyer-1", idempotencyKey: "privacy-deletion:buyer-1" },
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

test("privacy intake requires an exact verified session subject and stable subject key", async () => {
  const authorization = {
    kind: "verified_identity" as const,
    chatSessionId: "session-1",
    sessionUserId: "buyer-1",
    actorUserId: "buyer-1",
    subjectUserId: "buyer-1",
    idempotencyKey: "privacy-deletion:buyer-1",
  };
  const execution = await executeRegisteredConversationAction({
    tool: "record_privacy_request",
    authorization,
    execute: async () => ({ requestId: "privacy-1" }),
    summarize: () => ({
      authorization,
      privacyRequestId: "privacy-1",
      confirmationReference: "NEO-PRIV-0123456789ABCDEF",
      status: "pending",
      duplicate: false,
      expectedHandling: "admin_review_required",
      retentionDisclosure: "Some transaction, dispute, fraud-prevention, audit, or legal records may need to be retained.",
    }),
  });

  assert.equal(execution.execution.status, "executed");
  await assert.rejects(
    executeRegisteredConversationAction({
      tool: "record_privacy_request",
      authorization: { ...authorization, subjectUserId: "buyer-2" },
      execute: async () => ({ requestId: "privacy-2" }),
      summarize: () => ({
        authorization: { ...authorization, subjectUserId: "buyer-2" },
        privacyRequestId: "privacy-2",
        confirmationReference: "NEO-PRIV-0123456789ABCDEF",
        status: "pending",
        duplicate: false,
        expectedHandling: "admin_review_required",
        retentionDisclosure: "Some legal records may need to be retained.",
      }),
    }),
    /exact verified session subject/i,
  );
  await assert.rejects(
    executeRegisteredConversationAction({
      tool: "record_privacy_request",
      authorization: { ...authorization, idempotencyKey: "privacy-deletion:buyer-2" },
      execute: async () => ({ requestId: "privacy-2" }),
      summarize: () => ({
        authorization,
        privacyRequestId: "privacy-2",
        confirmationReference: "NEO-PRIV-0123456789ABCDEF",
        status: "pending",
        duplicate: false,
        expectedHandling: "admin_review_required",
        retentionDisclosure: "Some legal records may need to be retained.",
      }),
    }),
    /stable subject idempotency key/i,
  );
});

test("human support requests require the exact verified session requester and stable session key", async () => {
  const authorization = {
    kind: "verified_requester" as const,
    chatSessionId: "session-1",
    sessionUserId: "buyer-1",
    actorUserId: "buyer-1",
    requesterUserId: "buyer-1",
    idempotencyKey: "support-request:session-1:buyer-1",
  };
  const supportFact = {
    authorization,
    supportCaseId: "support-1",
    supportReference: "NEO-SUP-0123456789",
    status: "open" as const,
    duplicate: false,
    severity: "normal" as const,
    slaDueAt: "2026-07-17T18:00:00.000Z",
    slaStatus: "within_sla" as const,
    transcriptCheckpoint: { lastMessageId: "message-1", messageCount: 1, capturedAt: "2026-07-17T10:00:00.000Z" },
    resumeState: { roleContext: "buyer", currentIntent: "order_tracking", state: "order_tracking_needs_reference", stateVersion: 2 },
    automationScope: "conversation" as const,
    automationStatus: "paused" as const,
    expectedHandling: "assigned_admin_resume_required" as const,
  };
  const execution = await executeRegisteredConversationAction({
    tool: "request_human_support",
    authorization,
    execute: async () => ({ id: "support-1" }),
    summarize: () => supportFact,
  });
  assert.equal(execution.execution.status, "executed");

  await assert.rejects(
    executeRegisteredConversationAction({
      tool: "request_human_support",
      authorization: { ...authorization, requesterUserId: "buyer-2" },
      execute: async () => ({ id: "support-2" }),
      summarize: () => ({ ...supportFact, authorization: { ...authorization, requesterUserId: "buyer-2" } }),
    }),
    /exact verified session requester/i,
  );
  await assert.rejects(
    executeRegisteredConversationAction({
      tool: "request_human_support",
      authorization: { ...authorization, idempotencyKey: "support-request:session-2:buyer-1" },
      execute: async () => ({ id: "support-2" }),
      summarize: () => supportFact,
    }),
    /stable session requester idempotency key/i,
  );
});
