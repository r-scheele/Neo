import assert from "node:assert/strict";
import test from "node:test";

import {
  DIALOGUE_POLICY_VERSION,
  SEMANTIC_TURN_DELTA_VERSION,
  applyBuyerDiscoveryDialoguePolicy,
  type SemanticTurnDelta,
} from "../src/shared/conversation-policy";
import {
  applyConversationDecision,
  emptyCommerceSessionState,
  type CommerceSessionState,
  type ConversationDecisionTrace,
} from "../src/shared/conversation-state";

const now = "2026-07-16T12:00:00.000Z";

test("dialogue policy relaxes only the failed constraint and keeps the product goal", () => {
  const current = buyerState({ productQuery: "men's shoes", maximumPriceNaira: 50_000 });
  const delta = semanticDelta({
    dialogueActs: ["relax", "search"],
    constraints: [
      { kind: "product", operation: "keep", value: "men's shoes" },
      { kind: "maximum_price_naira", operation: "relax", previousValue: 50_000 },
    ],
    reference: { type: "last_failed_search", outcomeId: "outcome-1" },
  });
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Please show me what is available instead",
    currentState: current,
    trace: trace(),
    semanticDelta: delta,
    previousOutcome: {
      id: "outcome-1",
      type: "no_results",
      canonicalQuery: "men's shoes under ₦50,000",
      messageEventId: "message-1",
      constraints: { product: "men's shoes", maximum_price_naira: 50_000 },
    },
    action: "none",
  });
  const next = applyConversationDecision(current, result.trace, now);

  assert.equal(result.applied, true);
  assert.equal(result.version, DIALOGUE_POLICY_VERSION);
  assert.deepEqual(result.rejections, []);
  assert.match(result.notice ?? "", /without the previous price limit/i);
  assert.equal(next.buyer.productQuery, "men's shoes");
  assert.equal(next.buyer.maximumPriceNaira, undefined);
  assert.deepEqual(result.trace.requiredTools, ["search_products"]);
  assert.deepEqual(result.trace.missingInformation, []);
});

test("dialogue policy rejects ungrounded relaxation and explicit-price conflicts", () => {
  const current = buyerState({ productQuery: "men's shoes", maximumPriceNaira: 50_000 });
  const delta = semanticDelta({
    dialogueActs: ["relax", "search"],
    constraints: [{ kind: "maximum_price_naira", operation: "relax", previousValue: 50_000 }],
    reference: { type: "last_failed_search" },
  });
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Try under ₦80,000",
    currentState: current,
    trace: trace(),
    semanticDelta: delta,
    previousOutcome: { id: "outcome-2", type: "results", canonicalQuery: "men's shoes", messageEventId: "message-2", constraints: { product: "men's shoes" } },
    action: "none",
  });

  assert.equal(result.applied, false);
  assert.ok(result.rejections.includes("failed_search_reference_not_grounded"));
  assert.ok(result.rejections.includes("relaxation_without_failed_outcome:maximum_price_naira"));
  assert.ok(result.rejections.includes("relaxation_conflicts_with_explicit_price:maximum_price_naira"));
  assert.equal(result.trace.dialoguePolicyApplied, false);
  assert.deepEqual(result.trace.dialoguePolicyRejections, result.rejections);
});

test("dialogue policy switches goals without carrying stale constraints", () => {
  const current = buyerState({ productQuery: "men's shoes", colour: "black", size: "43", maximumPriceNaira: 50_000 });
  current.unresolvedQuestions = ["Which men's shoe did you mean?"];
  const delta = semanticDelta({
    dialogueActs: ["switch_goal", "search"],
    goalOperation: "switch",
    constraints: [
      { kind: "product", operation: "replace", previousValue: "men's shoes", value: "brown handbag" },
      { kind: "maximum_price_naira", operation: "replace", previousValue: 50_000, value: 20_000 },
    ],
    reference: { type: "last_failed_search" },
  });
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Forget that. Show me a brown handbag under ₦20,000",
    currentState: current,
    trace: trace({ productQuery: "brown handbag", maximumPriceNaira: 20_000 }),
    semanticDelta: delta,
    previousOutcome: { id: "outcome-3", type: "no_results", messageEventId: "message-3", constraints: { product: "men's shoes", maximum_price_naira: 50_000 } },
    action: "none",
  });
  const next = applyConversationDecision(current, result.trace, now);

  assert.equal(result.applied, true);
  assert.equal(next.buyer.productQuery, "brown handbag");
  assert.equal(next.buyer.maximumPriceNaira, 20_000);
  assert.equal(next.buyer.colour, undefined);
  assert.equal(next.buyer.size, undefined);
  assert.deepEqual(next.unresolvedQuestions, []);
});

test("dialogue policy drops an old budget when a new product switch has no price", () => {
  const current = buyerState({
    productQuery: "air fryer",
    colour: "black",
    size: "large",
    location: "Abuja",
    deliveryTiming: "today",
    maximumPriceNaira: 30_000,
  });
  const delta = semanticDelta({
    dialogueActs: ["switch_goal", "search"],
    goalOperation: "switch",
    constraints: [
      { kind: "product", operation: "replace", previousValue: "air fryer", value: "Samsung S23 Ultra" },
    ],
    reference: { type: "active_goal" },
  });
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Do you have a Samsung S23 Ultra?",
    currentState: current,
    trace: trace({ productQuery: "Samsung S23 Ultra" }),
    semanticDelta: delta,
    previousOutcome: {
      id: "outcome-air-fryer",
      type: "no_results",
      canonicalQuery: "air fryer under ₦30,000",
      messageEventId: "message-air-fryer",
      constraints: { product: "air fryer", maximum_price_naira: 30_000 },
    },
    action: "none",
  });
  const next = applyConversationDecision(current, result.trace, now);

  assert.equal(result.applied, true);
  assert.equal(next.buyer.productQuery, "Samsung S23 Ultra");
  assert.equal(next.buyer.maximumPriceNaira, undefined);
  assert.equal(next.buyer.colour, undefined);
  assert.equal(next.buyer.size, undefined);
  assert.equal(next.buyer.location, undefined);
  assert.equal(next.buyer.deliveryTiming, undefined);
});

test("dialogue policy cannot cross the read-only action boundary", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Buy it",
    currentState: buyerState({ productQuery: "speaker" }),
    trace: trace(),
    semanticDelta: semanticDelta({ dialogueActs: ["search"], constraints: [{ kind: "product", operation: "keep", value: "speaker" }] }),
    action: "payment_mark_paid",
  });

  assert.equal(result.applied, false);
  assert.ok(result.rejections.includes("read_only_boundary_required"));
});

test("dialogue policy adds a refinement without replacing the active product", () => {
  const current = buyerState({ productQuery: "handbag" });
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Make it brown",
    currentState: current,
    trace: trace(),
    semanticDelta: semanticDelta({
      dialogueActs: ["refine", "search"],
      constraints: [
        { kind: "product", operation: "keep", value: "handbag" },
        { kind: "colour", operation: "add", value: "brown" },
      ],
    }),
    action: "none",
  });
  const next = applyConversationDecision(current, result.trace, now);

  assert.equal(result.applied, true);
  assert.equal(next.buyer.productQuery, "handbag");
  assert.equal(next.buyer.colour, "brown");
  assert.match(result.notice ?? "", /refined the search/i);
});

test("dialogue policy applies a correction as a validated replacement", () => {
  const current = buyerState({ productQuery: "Fitbit Air" });
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "I meant Fitbit Charge",
    currentState: current,
    trace: trace({ productQuery: "Fitbit Charge" }),
    semanticDelta: semanticDelta({
      dialogueActs: ["correct", "search"],
      constraints: [{ kind: "product", operation: "replace", previousValue: "Fitbit Air", value: "Fitbit Charge" }],
      reference: { type: "last_failed_search", outcomeId: "outcome-4" },
    }),
    previousOutcome: { id: "outcome-4", type: "no_results", messageEventId: "message-4", constraints: { product: "Fitbit Air" } },
    action: "none",
  });
  const next = applyConversationDecision(current, result.trace, now);

  assert.equal(result.applied, true);
  assert.equal(next.buyer.productQuery, "Fitbit Charge");
  assert.match(result.notice ?? "", /corrected the product/i);
});

test("dialogue policy leaves the legacy trace untouched when the feature flag is off", () => {
  const originalTrace = trace();
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: false,
    message: "Try anything available",
    currentState: buyerState({ productQuery: "speaker", maximumPriceNaira: 20_000 }),
    trace: originalTrace,
    semanticDelta: semanticDelta({
      dialogueActs: ["relax", "search"],
      constraints: [{ kind: "maximum_price_naira", operation: "relax", previousValue: 20_000 }],
    }),
    action: "none",
  });

  assert.equal(result.applied, false);
  assert.equal(result.trace, originalTrace);
  assert.deepEqual(result.rejections, []);
});

test("dialogue policy rejects relaxing a constraint absent from the failed search snapshot", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Show me anything available",
    currentState: buyerState({ productQuery: "speaker", maximumPriceNaira: 20_000 }),
    trace: trace(),
    semanticDelta: semanticDelta({
      dialogueActs: ["relax", "search"],
      constraints: [{ kind: "maximum_price_naira", operation: "relax", previousValue: 20_000 }],
      reference: { type: "last_failed_search", outcomeId: "outcome-5" },
    }),
    previousOutcome: {
      id: "outcome-5",
      type: "no_results",
      messageEventId: "message-5",
      constraints: { product: "speaker" },
    },
    action: "none",
  });

  assert.equal(result.applied, false);
  assert.ok(result.rejections.includes("relaxed_constraint_not_in_failed_outcome:maximum_price_naira"));
});

test("dialogue policy keeps public group-deal discovery on its typed read-only goal and tool", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Find a group deal on an air fryer",
    currentState: buyerState({}),
    trace: {
      ...trace({ productQuery: "air fryer" }),
      intents: [{ type: "search_group_deals", confidence: 0.98 }],
      requiredTools: ["search_active_group_deals"],
    },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["search"],
      goal: { operation: "start", type: "buyer_group_deal_discovery" },
      constraints: [{ kind: "product", operation: "add", value: "air fryer" }],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "none",
  });

  assert.equal(result.applied, true);
  assert.deepEqual(result.rejections, []);
  assert.deepEqual(result.trace.requiredTools, ["search_active_group_deals"]);
  assert.equal(result.trace.semanticDelta?.goal.type, "buyer_group_deal_discovery");
});

test("dialogue policy keeps buyer order tracking on its verified read goal and tool", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Track order NEO-20260717-ABC123",
    currentState: buyerState({}),
    trace: {
      ...trace(),
      intents: [{ type: "track_order", confidence: 1 }],
      requiredTools: [],
    },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["ask"],
      goal: { operation: "continue", type: "buyer_order_tracking" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "none",
  });

  assert.equal(result.applied, true);
  assert.deepEqual(result.rejections, []);
  assert.deepEqual(result.trace.requiredTools, ["get_order_status"]);
  assert.equal(result.trace.semanticDelta?.goal.type, "buyer_order_tracking");
  assert.deepEqual(result.trace.proposedStateChanges, []);
});

test("dialogue policy accepts only the privacy deletion intake action contract", () => {
  const accepted = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Delete my Neo data",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "privacy_request", confidence: 1 }], requiredTools: ["record_privacy_request"] },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "start", type: "privacy_deletion_intake" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "none",
  });
  assert.equal(accepted.applied, true);
  assert.deepEqual(accepted.rejections, []);
  assert.deepEqual(accepted.trace.requiredTools, ["record_privacy_request"]);

  const denied = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Delete another person's data",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "privacy_request", confidence: 1 }], requiredTools: ["record_privacy_request", "request_refund"] },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm", "ask"],
      goal: { operation: "continue", type: "privacy_deletion_intake" },
      constraints: [{ kind: "product", operation: "add", value: "another subject" }],
      reference: { type: "last_result_set" },
      clarification: "proceed",
    },
    action: "none",
  });
  assert.equal(denied.applied, false);
  assert.ok(denied.rejections.includes("privacy_deletion_intake_tool_required"));
  assert.ok(denied.rejections.includes("privacy_deletion_intake_constraints_not_allowed"));
  assert.ok(denied.rejections.includes("privacy_deletion_intake_dialogue_act_required"));
  assert.ok(denied.rejections.includes("privacy_deletion_intake_active_goal_reference_required"));
});

test("dialogue policy accepts only the human support escalation action contract", () => {
  const accepted = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Please let me speak to a person",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "human_support_request", confidence: 1 }], requiredTools: ["request_human_support"] },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["request_support"],
      goal: { operation: "start", type: "human_support_escalation" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "none",
  });
  assert.equal(accepted.applied, true);
  assert.deepEqual(accepted.rejections, []);
  assert.deepEqual(accepted.trace.requiredTools, ["request_human_support"]);

  const denied = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Assign my case and resume it now",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "human_support_request", confidence: 1 }], requiredTools: ["request_human_support", "record_privacy_request"] },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "continue", type: "human_support_escalation" },
      constraints: [{ kind: "product", operation: "add", value: "another session" }],
      reference: { type: "last_result_set" },
      clarification: "proceed",
    },
    action: "none",
  });
  assert.equal(denied.applied, false);
  assert.ok(denied.rejections.includes("human_support_tool_required"));
  assert.ok(denied.rejections.includes("human_support_constraints_not_allowed"));
  assert.ok(denied.rejections.includes("human_support_dialogue_act_required"));
  assert.ok(denied.rejections.includes("human_support_active_goal_reference_required"));
});

test("dialogue policy rejects tracking deltas that carry shopping constraints or cross an action boundary", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Cancel order NEO-20260717-ABC123",
    currentState: buyerState({}),
    trace: {
      ...trace(),
      intents: [{ type: "track_order", confidence: 1 }],
      requiredTools: ["get_order_status"],
    },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["ask"],
      goal: { operation: "continue", type: "buyer_order_tracking" },
      constraints: [{ kind: "product", operation: "add", value: "speaker" }],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "payment_mark_paid",
  });

  assert.equal(result.applied, false);
  assert.ok(result.rejections.includes("tracking_constraints_not_allowed"));
  assert.ok(result.rejections.includes("read_only_boundary_required"));
});

test("dialogue policy accepts exactly one constraint-free seller order read", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Open the first order",
    currentState: buyerState({}),
    trace: {
      ...trace(),
      intents: [{ type: "read_seller_orders", confidence: 1 }],
      requiredTools: ["get_seller_order"],
    },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["select"],
      goal: { operation: "continue", type: "seller_order_reads" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "none",
  });

  assert.equal(result.applied, true);
  assert.deepEqual(result.rejections, []);
  assert.deepEqual(result.trace.requiredTools, ["get_seller_order"]);
  assert.equal(result.trace.semanticDelta?.goal.type, "seller_order_reads");
});

test("dialogue policy rejects seller order reads that carry constraints or multiple read tools", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Open my orders",
    currentState: buyerState({}),
    trace: {
      ...trace(),
      intents: [{ type: "read_seller_orders", confidence: 1 }],
      requiredTools: ["list_seller_orders", "get_seller_order"],
    },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["ask"],
      goal: { operation: "continue", type: "seller_order_reads" },
      constraints: [{ kind: "product", operation: "add", value: "wig" }],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "none",
  });

  assert.equal(result.applied, false);
  assert.ok(result.rejections.includes("seller_order_constraints_not_allowed"));
  assert.ok(result.rejections.includes("exactly_one_seller_order_read_required"));
});

test("dialogue policy rejects seller order reads with non-read dialogue acts or stale search references", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Confirm the first order",
    currentState: buyerState({}),
    trace: {
      ...trace(),
      intents: [{ type: "read_seller_orders", confidence: 1 }],
      requiredTools: ["get_seller_order"],
    },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "continue", type: "seller_order_reads" },
      constraints: [],
      reference: { type: "last_result_set" },
      clarification: "proceed",
    },
    action: "none",
  });

  assert.equal(result.applied, false);
  assert.ok(result.rejections.includes("seller_order_read_dialogue_act_required"));
  assert.ok(result.rejections.includes("seller_order_active_goal_reference_required"));
});

test("dialogue policy accepts a constraint-free seller payout read", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Show my payout summary",
    currentState: buyerState({}),
    trace: {
      ...trace(),
      intents: [{ type: "read_seller_payouts", confidence: 1 }],
      requiredTools: ["get_seller_payout_summary"],
    },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["ask"],
      goal: { operation: "continue", type: "seller_payout_reads" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "none",
  });

  assert.equal(result.applied, true);
  assert.deepEqual(result.rejections, []);
  assert.deepEqual(result.trace.requiredTools, ["get_seller_payout_summary"]);
});

test("dialogue policy rejects seller payout constraints and action-bearing turns", () => {
  const result = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Transfer my payout now",
    currentState: buyerState({}),
    trace: {
      ...trace(),
      intents: [{ type: "read_seller_payouts", confidence: 1 }],
      requiredTools: ["get_seller_payout_summary"],
    },
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "continue", type: "seller_payout_reads" },
      constraints: [{ kind: "product", operation: "add", value: "transfer" }],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
    action: "payment_mark_paid",
  });

  assert.equal(result.applied, false);
  assert.ok(result.rejections.includes("read_only_boundary_required"));
  assert.ok(result.rejections.includes("seller_payout_constraints_not_allowed"));
  assert.ok(result.rejections.includes("seller_payout_read_dialogue_act_required"));
});

test("dialogue policy accepts one bounded seller customer read and rejects action authority", () => {
  const accepted = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Open customer one",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "read_seller_customers", confidence: 1 }], requiredTools: ["get_seller_customer"] },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["select"], goal: { operation: "continue", type: "seller_customer_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "none",
  });
  assert.equal(accepted.applied, true);
  const rejected = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Message customer one",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "read_seller_customers", confidence: 1 }], requiredTools: ["list_seller_customers", "get_seller_customer"], requiresConfirmation: true },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "seller_customer_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "payment_mark_paid",
  });
  assert.equal(rejected.applied, false);
  assert.ok(rejected.rejections.includes("read_only_boundary_required"));
  assert.ok(rejected.rejections.includes("exactly_one_seller_customer_read_required"));
});

test("dialogue policy accepts seller workspace status only as one read-only tool", () => {
  const accepted = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "What is my shop verification status?",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "read_seller_workspace_status", confidence: 1 }], requiredTools: ["get_seller_workspace_status"] },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["ask"], goal: { operation: "continue", type: "seller_workspace_status_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "none",
  });
  assert.equal(accepted.applied, true);
  const rejected = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Start verification",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "read_seller_workspace_status", confidence: 1 }], requiredTools: ["get_seller_workspace_status", "record_privacy_request"], requiresConfirmation: true },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "seller_workspace_status_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "payment_mark_paid",
  });
  assert.equal(rejected.applied, false);
  assert.ok(rejected.rejections.includes("read_only_boundary_required"));
  assert.ok(rejected.rejections.includes("exactly_one_seller_workspace_status_read_required"));
  assert.ok(rejected.rejections.includes("seller_workspace_status_read_dialogue_act_required"));
});

test("dialogue policy accepts bounded buyer pre-action reads and rejects action authority", () => {
  const accepted = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Continue with that cart",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "read_buyer_pre_action", confidence: 1 }], requiredTools: ["get_buyer_saved_cart", "get_buyer_pending_checkout"] },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["resume_goal"], goal: { operation: "resume", type: "buyer_pre_action_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "none",
  });
  assert.equal(accepted.applied, true);
  assert.deepEqual(accepted.trace.requiredTools, ["get_buyer_saved_cart", "get_buyer_pending_checkout"]);

  const rejected = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Confirm the order",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "read_buyer_pre_action", confidence: 1 }], requiredTools: ["get_buyer_pending_checkout", "create_order"], requiresConfirmation: true },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "buyer_pre_action_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "payment_mark_paid",
  });
  assert.equal(rejected.applied, false);
  assert.ok(rejected.rejections.includes("read_only_boundary_required"));
  assert.ok(rejected.rejections.includes("buyer_pre_action_read_tools_required"));
  assert.ok(rejected.rejections.includes("buyer_pre_action_read_dialogue_act_required"));
});

test("dialogue policy accepts exactly one seller product read and rejects action authority", () => {
  const accepted = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Show my catalogue",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "read_seller_products", confidence: 1 }], requiredTools: ["list_seller_catalogue"] },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["ask"], goal: { operation: "continue", type: "seller_product_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "none",
  });
  assert.equal(accepted.applied, true);
  const rejected = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "Publish the draft",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "read_seller_products", confidence: 1 }], requiredTools: ["get_seller_product_draft", "create_order"], requiresConfirmation: true },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "seller_product_reads" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "payment_mark_paid",
  });
  assert.equal(rejected.applied, false);
  assert.ok(rejected.rejections.includes("read_only_boundary_required"));
  assert.ok(rejected.rejections.includes("exactly_one_seller_product_read_required"));
});

test("dialogue policy keeps cart, quote staging, and confirmed checkout as distinct buyer actions", () => {
  const cases = [
    { intent: "modify_cart" as const, tool: ["update_buyer_cart"] as const, goal: "buyer_cart_mutation" as const, confirmation: false, act: "select" as const },
    { intent: "start_checkout" as const, tool: ["accept_checkout_quote"] as const, goal: "buyer_checkout_staging" as const, confirmation: false, act: "confirm" as const },
    { intent: "start_checkout" as const, tool: ["create_order", "initiate_payment"] as const, goal: "buyer_confirmed_checkout" as const, confirmation: true, act: "confirm" as const },
  ];
  for (const item of cases) {
    const result = applyBuyerDiscoveryDialoguePolicy({
      enabled: true,
      message: "structured buyer checkout action",
      currentState: buyerState({}),
      trace: { ...trace(), intents: [{ type: item.intent, confidence: 1 }], requiredTools: [...item.tool], requiresConfirmation: item.confirmation, confirmationProvided: item.confirmation },
      semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: [item.act], goal: { operation: "continue", type: item.goal }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
      action: "none",
    });
    assert.equal(result.applied, true, item.goal);
    assert.deepEqual(result.trace.requiredTools, [...item.tool]);
  }

  const crossed = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "try to place it while staging",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "start_checkout", confidence: 1 }], requiredTools: ["accept_checkout_quote", "create_order"], requiresConfirmation: false },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "buyer_checkout_staging" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "none",
  });
  assert.equal(crossed.applied, false);
  assert.ok(crossed.rejections.includes("exactly_one_checkout_staging_action_required"));
});

test("dialogue policy keeps cancellation, refund request, and review as separately authorized buyer actions", () => {
  const cases = [
    { intent: "cancel_order" as const, action: "cancel_order" as const, goal: "buyer_order_cancellation" as const, confirmation: true, act: "cancel" as const },
    { intent: "request_refund" as const, action: "request_refund" as const, goal: "buyer_refund_request" as const, confirmation: true, act: "confirm" as const },
    { intent: "create_review" as const, action: "create_review" as const, goal: "buyer_order_review" as const, confirmation: false, act: "confirm" as const },
  ];
  for (const item of cases) {
    const result = applyBuyerDiscoveryDialoguePolicy({
      enabled: true,
      message: "structured post-purchase buyer action",
      currentState: buyerState({}),
      trace: { ...trace(), intents: [{ type: item.intent, confidence: 1 }], requiredTools: ["get_order_status", item.action], requiresConfirmation: item.confirmation, confirmationProvided: item.confirmation },
      semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: [item.act], goal: { operation: "continue", type: item.goal }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
      action: "none",
    });
    assert.equal(result.applied, true, item.goal);
    assert.deepEqual(result.trace.requiredTools, ["get_order_status", item.action]);
  }

  const crossed = applyBuyerDiscoveryDialoguePolicy({
    enabled: true,
    message: "refund and review together",
    currentState: buyerState({}),
    trace: { ...trace(), intents: [{ type: "request_refund", confidence: 1 }], requiredTools: ["get_order_status", "request_refund", "create_review"], requiresConfirmation: true },
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "buyer_refund_request" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
    action: "none",
  });
  assert.equal(crossed.applied, false);
  assert.ok(crossed.rejections.includes("buyer_refund_request_tools_required"));
});

function semanticDelta(input: {
  dialogueActs: SemanticTurnDelta["dialogueActs"];
  constraints: SemanticTurnDelta["constraints"];
  goalOperation?: SemanticTurnDelta["goal"]["operation"];
  reference?: SemanticTurnDelta["reference"];
}): SemanticTurnDelta {
  return {
    schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
    dialogueActs: input.dialogueActs,
    goal: { operation: input.goalOperation ?? "continue", type: "buyer_product_discovery" },
    constraints: input.constraints,
    reference: input.reference ?? { type: "active_goal" },
    clarification: "proceed",
  };
}

function trace(entities: ConversationDecisionTrace["entities"] = {}): ConversationDecisionTrace {
  return {
    id: "decision-1",
    intents: [{ type: "search_products", confidence: 0.9 }],
    entities,
    proposedStateChanges: [],
    requiredTools: [],
    missingInformation: ["What product would you like to buy?"],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Use the accepted semantic delta.",
  };
}

function buyerState(buyer: Partial<CommerceSessionState["buyer"]>): CommerceSessionState {
  const state = emptyCommerceSessionState(now);
  state.buyer = { ...state.buyer, ...buyer };
  return state;
}
