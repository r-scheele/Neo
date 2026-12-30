import { parseNigerianPriceConstraint } from "../commerce/commerce-language";
import type {
  CommerceSessionState,
  ConversationDecisionTrace,
  ConversationEntities,
  ConversationIntentType,
  ConversationStateChange,
  ConversationStatePath,
  ConversationToolName,
} from "./conversation-state";
import { defineDomainPolicyRegistration, evaluateDomainPolicy } from "./platform/domain-policy";

export const SEMANTIC_TURN_DELTA_VERSION = "neo-semantic-turn-delta-v2" as const;
export const DIALOGUE_POLICY_VERSION = "neo-dialogue-policy-v2" as const;

export const ASSISTANT_DIALOGUE_ACTS = [
  "greet", "ask", "search", "refine", "relax", "replace", "reject", "correct", "compare",
  "select", "confirm", "cancel", "switch_goal", "resume_goal", "request_support",
] as const;
export type AssistantDialogueAct = (typeof ASSISTANT_DIALOGUE_ACTS)[number];

export const ASSISTANT_CONSTRAINT_OPERATIONS = ["add", "replace", "remove", "relax", "keep"] as const;
export type AssistantConstraintOperation = (typeof ASSISTANT_CONSTRAINT_OPERATIONS)[number];

export const ASSISTANT_GOAL_OPERATIONS = ["start", "continue", "suspend", "switch", "resume", "complete", "abandon"] as const;
export type AssistantGoalOperation = (typeof ASSISTANT_GOAL_OPERATIONS)[number];

export type AssistantConstraintKind =
  | "product"
  | "category"
  | "brand"
  | "size"
  | "colour"
  | "quantity"
  | "minimum_price_naira"
  | "maximum_price_naira"
  | "location"
  | "delivery_timing"
  | "seller";

export const ASSISTANT_CONSTRAINT_KINDS: AssistantConstraintKind[] = [
  "product", "category", "brand", "size", "colour", "quantity", "minimum_price_naira",
  "maximum_price_naira", "location", "delivery_timing", "seller",
];

export type AssistantReferenceType = "last_failed_search" | "last_result_set" | "active_goal";
export const ASSISTANT_REFERENCE_TYPES: AssistantReferenceType[] = ["last_failed_search", "last_result_set", "active_goal"];

export type SemanticTurnDelta = {
  schemaVersion: typeof SEMANTIC_TURN_DELTA_VERSION;
  dialogueActs: AssistantDialogueAct[];
  goal: {
    operation: AssistantGoalOperation;
    type: "buyer_product_discovery" | "buyer_group_deal_discovery" | "buyer_group_deal_participation" | "buyer_cart_mutation" | "buyer_checkout_staging" | "buyer_confirmed_checkout" | "buyer_order_cancellation" | "buyer_refund_request" | "buyer_order_review" | "buyer_order_tracking" | "buyer_pre_action_reads" | "privacy_deletion_intake" | "human_support_escalation" | "seller_order_reads" | "seller_payout_reads" | "seller_customer_reads" | "seller_workspace_status_reads" | "seller_product_reads" | "seller_registration_action" | "seller_product_publication_action" | "seller_order_fulfilment_action" | "seller_customer_follow_up_action" | "seller_protected_handoff_action";
  };
  constraints: Array<{
    kind: AssistantConstraintKind;
    operation: AssistantConstraintOperation;
    value?: string | number;
    previousValue?: string | number;
  }>;
  reference?: {
    type: AssistantReferenceType;
    outcomeId?: string;
  };
  clarification: "proceed" | "ask_one_targeted_question";
};

export type BuyerDiscoveryOutcomeContext = {
  id: string;
  type: "results" | "no_results";
  canonicalQuery?: string;
  messageEventId: string;
  constraints: Partial<Record<PolicyConstraintKind, string | number>>;
};

export type DialoguePolicyResult = {
  applied: boolean;
  version: typeof DIALOGUE_POLICY_VERSION;
  acceptedDelta?: SemanticTurnDelta;
  trace: ConversationDecisionTrace;
  needsClarification?: boolean;
  clarificationQuestion?: string;
  notice?: string;
  rejections: string[];
};

function applyCommerceBuyerDiscoveryDialoguePolicy(input: {
  enabled: boolean;
  message: string;
  currentState: CommerceSessionState;
  trace: ConversationDecisionTrace;
  semanticDelta?: SemanticTurnDelta;
  previousOutcome?: BuyerDiscoveryOutcomeContext;
  action: string;
}): DialoguePolicyResult {
  const unchanged = (): DialoguePolicyResult => ({
    applied: false,
    version: DIALOGUE_POLICY_VERSION,
    trace: input.trace,
    rejections: [],
  });
  if (!input.enabled || !input.semanticDelta) return unchanged();

  const delta = input.semanticDelta;
  const rejections: string[] = [];
  if (delta.schemaVersion !== SEMANTIC_TURN_DELTA_VERSION) rejections.push("unsupported_schema_version");
  const privacyDeletionGoal = delta.goal.type === "privacy_deletion_intake";
  const humanSupportGoal = delta.goal.type === "human_support_escalation";
  const sellerRegistrationActionGoal = delta.goal.type === "seller_registration_action";
  const sellerProductPublicationActionGoal = delta.goal.type === "seller_product_publication_action";
  const sellerOrderFulfilmentActionGoal = delta.goal.type === "seller_order_fulfilment_action";
  const sellerCustomerFollowUpActionGoal = delta.goal.type === "seller_customer_follow_up_action";
  const sellerProtectedHandoffActionGoal = delta.goal.type === "seller_protected_handoff_action";
  const sellerActionGoal = sellerRegistrationActionGoal || sellerProductPublicationActionGoal || sellerOrderFulfilmentActionGoal || sellerCustomerFollowUpActionGoal || sellerProtectedHandoffActionGoal;
  const groupDealParticipationGoal = delta.goal.type === "buyer_group_deal_participation";
  const buyerCartMutationGoal = delta.goal.type === "buyer_cart_mutation";
  const buyerCheckoutStagingGoal = delta.goal.type === "buyer_checkout_staging";
  const buyerConfirmedCheckoutGoal = delta.goal.type === "buyer_confirmed_checkout";
  const buyerOrderCancellationGoal = delta.goal.type === "buyer_order_cancellation";
  const buyerRefundRequestGoal = delta.goal.type === "buyer_refund_request";
  const buyerOrderReviewGoal = delta.goal.type === "buyer_order_review";
  const buyerPostPurchaseActionGoal = buyerOrderCancellationGoal || buyerRefundRequestGoal || buyerOrderReviewGoal;
  const buyerActionGoal = groupDealParticipationGoal || buyerCartMutationGoal || buyerCheckoutStagingGoal || buyerConfirmedCheckoutGoal || buyerPostPurchaseActionGoal;
  const governedActionGoal = buyerActionGoal || privacyDeletionGoal || humanSupportGoal || sellerActionGoal;
  const confirmationRequired = groupDealParticipationGoal || buyerConfirmedCheckoutGoal || buyerOrderCancellationGoal || buyerRefundRequestGoal;
  if (input.action !== "none" || (governedActionGoal ? input.trace.requiresConfirmation !== confirmationRequired : input.trace.requiresConfirmation)) {
    rejections.push(sellerActionGoal ? "seller_action_boundary_required" : humanSupportGoal ? "human_support_boundary_required" : privacyDeletionGoal ? "privacy_deletion_intake_boundary_required" : buyerActionGoal ? "buyer_action_boundary_required" : "read_only_boundary_required");
  }
  const groupDealGoal = delta.goal.type === "buyer_group_deal_discovery";
  const orderTrackingGoal = delta.goal.type === "buyer_order_tracking";
  const buyerPreActionGoal = delta.goal.type === "buyer_pre_action_reads";
  const sellerOrderGoal = delta.goal.type === "seller_order_reads";
  const sellerPayoutGoal = delta.goal.type === "seller_payout_reads";
  const sellerCustomerGoal = delta.goal.type === "seller_customer_reads";
  const sellerWorkspaceStatusGoal = delta.goal.type === "seller_workspace_status_reads";
  const sellerProductGoal = delta.goal.type === "seller_product_reads";
  const expectedIntent: ConversationIntentType = sellerProtectedHandoffActionGoal ? "seller_protected_handoff_action" : sellerCustomerFollowUpActionGoal ? "seller_customer_follow_up_action" : sellerOrderFulfilmentActionGoal ? "seller_order_fulfilment_action" : sellerProductPublicationActionGoal ? "seller_product_publication_action" : sellerRegistrationActionGoal ? "seller_registration_action" : humanSupportGoal ? "human_support_request" : privacyDeletionGoal ? "privacy_request" : sellerProductGoal ? "read_seller_products" : sellerWorkspaceStatusGoal ? "read_seller_workspace_status" : sellerCustomerGoal ? "read_seller_customers" : sellerPayoutGoal ? "read_seller_payouts" : sellerOrderGoal ? "read_seller_orders" : buyerPreActionGoal ? "read_buyer_pre_action" : orderTrackingGoal ? "track_order" : buyerOrderCancellationGoal ? "cancel_order" : buyerRefundRequestGoal ? "request_refund" : buyerOrderReviewGoal ? "create_review" : buyerCartMutationGoal ? "modify_cart" : buyerCheckoutStagingGoal || buyerConfirmedCheckoutGoal ? "start_checkout" : groupDealParticipationGoal ? "join_group_deal" : groupDealGoal ? "search_group_deals" : "search_products";
  const sellerOrderTool = input.trace.requiredTools.includes("get_seller_order") ? "get_seller_order" : "list_seller_orders";
  const sellerCustomerTool = input.trace.requiredTools.includes("get_seller_customer") ? "get_seller_customer" : "list_seller_customers";
  const sellerProductTool = input.trace.requiredTools.includes("get_seller_product_draft") ? "get_seller_product_draft" : "list_seller_catalogue";
  const sellerFulfilmentTool = input.trace.requiredTools.find((tool) => tool.startsWith("seller_order_")) ?? "seller_order_confirm_stock";
  const expectedTool: ConversationToolName = sellerProtectedHandoffActionGoal ? "open_seller_protected_handoff" : sellerCustomerFollowUpActionGoal ? "queue_seller_customer_follow_up" : sellerOrderFulfilmentActionGoal ? sellerFulfilmentTool : sellerProductPublicationActionGoal ? "publish_seller_product" : sellerRegistrationActionGoal ? "create_seller_workspace" : humanSupportGoal ? "request_human_support" : privacyDeletionGoal ? "record_privacy_request" : sellerProductGoal ? sellerProductTool : sellerWorkspaceStatusGoal ? "get_seller_workspace_status" : sellerCustomerGoal ? sellerCustomerTool : sellerPayoutGoal ? "get_seller_payout_summary" : sellerOrderGoal ? sellerOrderTool : buyerPreActionGoal ? "get_buyer_pending_checkout" : orderTrackingGoal ? "get_order_status" : buyerOrderCancellationGoal ? "cancel_order" : buyerRefundRequestGoal ? "request_refund" : buyerOrderReviewGoal ? "create_review" : buyerCartMutationGoal ? "update_buyer_cart" : buyerCheckoutStagingGoal ? "accept_checkout_quote" : buyerConfirmedCheckoutGoal ? "create_order" : groupDealParticipationGoal ? "join_group_deal" : groupDealGoal ? "search_active_group_deals" : "search_products";
  if (!input.trace.intents.some((intent) => intent.type === expectedIntent)) rejections.push(sellerActionGoal ? "seller_action_intent_required" : humanSupportGoal ? "human_support_intent_required" : privacyDeletionGoal ? "privacy_deletion_intake_intent_required" : sellerProductGoal ? "seller_product_read_intent_required" : sellerWorkspaceStatusGoal ? "seller_workspace_status_read_intent_required" : sellerCustomerGoal ? "seller_customer_read_intent_required" : sellerPayoutGoal ? "seller_payout_read_intent_required" : sellerOrderGoal ? "seller_order_read_intent_required" : buyerPreActionGoal ? "buyer_pre_action_read_intent_required" : orderTrackingGoal ? "tracking_intent_required" : "search_intent_required");
  if (delta.goal.type !== "buyer_product_discovery" && !groupDealGoal && !buyerActionGoal && !orderTrackingGoal && !buyerPreActionGoal && !privacyDeletionGoal && !humanSupportGoal && !sellerActionGoal && !sellerOrderGoal && !sellerPayoutGoal && !sellerCustomerGoal && !sellerWorkspaceStatusGoal && !sellerProductGoal) rejections.push("unsupported_goal_type");
  if ((buyerActionGoal || orderTrackingGoal || buyerPreActionGoal || privacyDeletionGoal || humanSupportGoal || sellerActionGoal || sellerOrderGoal || sellerPayoutGoal || sellerCustomerGoal || sellerWorkspaceStatusGoal || sellerProductGoal) && delta.constraints.length > 0) rejections.push(sellerActionGoal ? "seller_action_constraints_not_allowed" : humanSupportGoal ? "human_support_constraints_not_allowed" : privacyDeletionGoal ? "privacy_deletion_intake_constraints_not_allowed" : buyerActionGoal ? "buyer_action_constraints_not_allowed" : buyerPreActionGoal ? "buyer_pre_action_constraints_not_allowed" : sellerProductGoal ? "seller_product_constraints_not_allowed" : sellerWorkspaceStatusGoal ? "seller_workspace_status_constraints_not_allowed" : sellerCustomerGoal ? "seller_customer_constraints_not_allowed" : sellerPayoutGoal ? "seller_payout_constraints_not_allowed" : sellerOrderGoal ? "seller_order_constraints_not_allowed" : "tracking_constraints_not_allowed");
  if (buyerCartMutationGoal && (input.trace.requiredTools.length !== 1 || input.trace.requiredTools[0] !== "update_buyer_cart")) rejections.push("exactly_one_cart_mutation_action_required");
  if (buyerCheckoutStagingGoal && (input.trace.requiredTools.length !== 1 || input.trace.requiredTools[0] !== "accept_checkout_quote")) rejections.push("exactly_one_checkout_staging_action_required");
  if (buyerConfirmedCheckoutGoal && (input.trace.requiredTools.length !== 2 || !input.trace.requiredTools.includes("create_order") || !input.trace.requiredTools.includes("initiate_payment"))) rejections.push("confirmed_checkout_actions_required");
  if (buyerOrderCancellationGoal && (input.trace.requiredTools.length !== 2 || !input.trace.requiredTools.includes("get_order_status") || !input.trace.requiredTools.includes("cancel_order"))) rejections.push("buyer_cancellation_tools_required");
  if (buyerRefundRequestGoal && (input.trace.requiredTools.length !== 2 || !input.trace.requiredTools.includes("get_order_status") || !input.trace.requiredTools.includes("request_refund"))) rejections.push("buyer_refund_request_tools_required");
  if (buyerOrderReviewGoal && (input.trace.requiredTools.length !== 2 || !input.trace.requiredTools.includes("get_order_status") || !input.trace.requiredTools.includes("create_review"))) rejections.push("buyer_order_review_tools_required");
  if (buyerPostPurchaseActionGoal && (delta.dialogueActs.length !== 1 || (delta.dialogueActs[0] !== "cancel" && delta.dialogueActs[0] !== "confirm" && delta.dialogueActs[0] !== "resume_goal"))) rejections.push("buyer_post_purchase_dialogue_act_required");
  if (buyerPostPurchaseActionGoal && delta.reference?.type !== "active_goal") rejections.push("buyer_post_purchase_active_goal_reference_required");
  if ((buyerCartMutationGoal || buyerCheckoutStagingGoal || buyerConfirmedCheckoutGoal) && (delta.dialogueActs.length !== 1 || (delta.dialogueActs[0] !== "select" && delta.dialogueActs[0] !== "confirm" && delta.dialogueActs[0] !== "resume_goal"))) rejections.push("buyer_checkout_dialogue_act_required");
  if ((buyerCartMutationGoal || buyerCheckoutStagingGoal || buyerConfirmedCheckoutGoal) && delta.reference?.type !== "active_goal") rejections.push("buyer_checkout_active_goal_reference_required");
  if (groupDealParticipationGoal) {
    if (input.trace.requiredTools.length !== 1 || input.trace.requiredTools[0] !== "join_group_deal") rejections.push("exactly_one_group_deal_action_required");
    if (delta.dialogueActs.length !== 1 || (delta.dialogueActs[0] !== "select" && delta.dialogueActs[0] !== "confirm" && delta.dialogueActs[0] !== "resume_goal")) rejections.push("group_deal_participation_dialogue_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("group_deal_participation_active_goal_reference_required");
  }
  if (privacyDeletionGoal) {
    if (input.trace.requiredTools.length !== 1 || input.trace.requiredTools[0] !== "record_privacy_request") rejections.push("privacy_deletion_intake_tool_required");
    if (delta.dialogueActs.length !== 1 || delta.dialogueActs[0] !== "confirm") rejections.push("privacy_deletion_intake_dialogue_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("privacy_deletion_intake_active_goal_reference_required");
  }
  if (humanSupportGoal) {
    if (input.trace.requiredTools.length !== 1 || input.trace.requiredTools[0] !== "request_human_support") rejections.push("human_support_tool_required");
    if (delta.dialogueActs.length !== 1 || delta.dialogueActs[0] !== "request_support") rejections.push("human_support_dialogue_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("human_support_active_goal_reference_required");
  }
  if (sellerActionGoal) {
    const tools = input.trace.requiredTools.filter((tool) => tool === expectedTool);
    if (tools.length !== 1 || input.trace.requiredTools.length !== 1) rejections.push("exactly_one_seller_action_required");
    if (delta.dialogueActs.length !== 1 || delta.dialogueActs[0] !== "confirm") rejections.push("seller_action_confirmation_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("seller_action_active_goal_reference_required");
    if (!input.trace.confirmationProvided) rejections.push("seller_action_explicit_request_required");
  }
  if (buyerPreActionGoal) {
    const tools = input.trace.requiredTools.filter((tool) => tool === "get_buyer_saved_cart" || tool === "get_buyer_pending_checkout");
    if (tools.length !== input.trace.requiredTools.length || !tools.includes("get_buyer_pending_checkout") || tools.length > 2) rejections.push("buyer_pre_action_read_tools_required");
    if (delta.dialogueActs.some((act) => act !== "ask" && act !== "resume_goal")) rejections.push("buyer_pre_action_read_dialogue_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("buyer_pre_action_active_goal_reference_required");
  }
  if (sellerOrderGoal) {
    const sellerTools = input.trace.requiredTools.filter((tool) => tool === "list_seller_orders" || tool === "get_seller_order");
    if (sellerTools.length !== 1) rejections.push("exactly_one_seller_order_read_required");
    if (delta.dialogueActs.some((act) => act !== "ask" && act !== "select" && act !== "resume_goal")) {
      rejections.push("seller_order_read_dialogue_act_required");
    }
    if (delta.reference?.type !== "active_goal") rejections.push("seller_order_active_goal_reference_required");
  }
  if (sellerPayoutGoal) {
    const payoutTools = input.trace.requiredTools.filter((tool) => tool === "get_seller_payout_summary");
    if (payoutTools.length !== 1) rejections.push("exactly_one_seller_payout_read_required");
    if (delta.dialogueActs.some((act) => act !== "ask" && act !== "resume_goal")) rejections.push("seller_payout_read_dialogue_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("seller_payout_active_goal_reference_required");
  }
  if (sellerCustomerGoal) {
    const customerTools = input.trace.requiredTools.filter((tool) => tool === "list_seller_customers" || tool === "get_seller_customer");
    if (customerTools.length !== 1) rejections.push("exactly_one_seller_customer_read_required");
    if (delta.dialogueActs.some((act) => act !== "ask" && act !== "select" && act !== "resume_goal")) rejections.push("seller_customer_read_dialogue_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("seller_customer_active_goal_reference_required");
  }
  if (sellerWorkspaceStatusGoal) {
    const tools = input.trace.requiredTools.filter((tool) => tool === "get_seller_workspace_status");
    if (tools.length !== 1 || input.trace.requiredTools.length !== 1) rejections.push("exactly_one_seller_workspace_status_read_required");
    if (delta.dialogueActs.some((act) => act !== "ask" && act !== "resume_goal")) rejections.push("seller_workspace_status_read_dialogue_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("seller_workspace_status_active_goal_reference_required");
  }
  if (sellerProductGoal) {
    const tools = input.trace.requiredTools.filter((tool) => tool === "list_seller_catalogue" || tool === "get_seller_product_draft");
    if (tools.length !== 1 || input.trace.requiredTools.length !== 1) rejections.push("exactly_one_seller_product_read_required");
    if (delta.dialogueActs.some((act) => act !== "ask" && act !== "resume_goal")) rejections.push("seller_product_read_dialogue_act_required");
    if (delta.reference?.type !== "active_goal") rejections.push("seller_product_active_goal_reference_required");
  }
  if (delta.dialogueActs.length === 0 || delta.dialogueActs.some((act) => !ASSISTANT_DIALOGUE_ACTS.includes(act))) rejections.push("invalid_dialogue_act");
  if (delta.reference?.type === "last_failed_search" && input.previousOutcome?.type !== "no_results") rejections.push("failed_search_reference_not_grounded");
  if (delta.reference?.type === "last_result_set" && input.previousOutcome?.type !== "results") rejections.push("result_set_reference_not_grounded");
  if (delta.reference?.outcomeId && delta.reference.outcomeId !== input.previousOutcome?.id) rejections.push("outcome_reference_mismatch");

  const stateChanges: ConversationStateChange[] = [];
  const entities: ConversationEntities = { ...input.trace.entities };
  if (!buyerActionGoal && !orderTrackingGoal && !buyerPreActionGoal && !privacyDeletionGoal && !humanSupportGoal && !sellerActionGoal && !sellerOrderGoal && !sellerPayoutGoal && !sellerCustomerGoal && !sellerWorkspaceStatusGoal && !sellerProductGoal && delta.goal.operation === "switch") {
    for (const kind of POLICY_CONSTRAINT_KINDS) {
      const current = constraintValue(input.currentState, kind);
      if (current === undefined) continue;
      const path = constraintPath(kind);
      stateChanges.push({ operation: "clear", path });
      deleteConstraintEntity(entities, kind);
    }
    stateChanges.push({ operation: "clear", path: "unresolvedQuestions" });
  }

  const seenKinds = new Set<AssistantConstraintKind>();
  for (const constraint of buyerActionGoal || orderTrackingGoal || buyerPreActionGoal || privacyDeletionGoal || humanSupportGoal || sellerActionGoal || sellerOrderGoal || sellerPayoutGoal || sellerCustomerGoal || sellerWorkspaceStatusGoal || sellerProductGoal ? [] : delta.constraints) {
    if (seenKinds.has(constraint.kind)) {
      rejections.push(`duplicate_constraint:${constraint.kind}`);
      continue;
    }
    seenKinds.add(constraint.kind);
    if (!POLICY_CONSTRAINT_KINDS.includes(constraint.kind as PolicyConstraintKind)) {
      rejections.push(`unsupported_constraint:${constraint.kind}`);
      continue;
    }
    const kind = constraint.kind as PolicyConstraintKind;
    const current = constraintValue(input.currentState, kind);
    if (constraint.previousValue !== undefined && !sameValue(current, constraint.previousValue)) {
      rejections.push(`previous_value_mismatch:${kind}`);
    }
    if (constraint.operation === "keep") {
      if (current === undefined) rejections.push(`missing_kept_constraint:${kind}`);
      if (constraint.value !== undefined && !sameValue(current, constraint.value)) rejections.push(`kept_value_mismatch:${kind}`);
      continue;
    }
    if (constraint.operation === "relax" || constraint.operation === "remove") {
      if (current === undefined) rejections.push(`missing_removable_constraint:${kind}`);
      if (constraint.operation === "relax" && input.previousOutcome?.type !== "no_results") rejections.push(`relaxation_without_failed_outcome:${kind}`);
      const failedConstraint = input.previousOutcome?.constraints[kind];
      if (constraint.operation === "relax" && failedConstraint === undefined) rejections.push(`relaxed_constraint_not_in_failed_outcome:${kind}`);
      if (constraint.operation === "relax" && current !== undefined && failedConstraint !== undefined && !sameValue(current, failedConstraint)) {
        rejections.push(`relaxed_constraint_changed_since_failed_outcome:${kind}`);
      }
      if (constraint.operation === "relax" && parseNigerianPriceConstraint(input.message)) rejections.push(`relaxation_conflicts_with_explicit_price:${kind}`);
      stateChanges.push({ operation: "clear", path: constraintPath(kind) });
      deleteConstraintEntity(entities, kind);
      continue;
    }
    if (constraint.value === undefined || !validConstraintValue(kind, constraint.value)) {
      rejections.push(`invalid_constraint_value:${kind}`);
      continue;
    }
    if (constraint.operation === "add" && current !== undefined && delta.goal.operation !== "switch") rejections.push(`constraint_already_exists:${kind}`);
    if (constraint.operation === "replace" && current === undefined && delta.goal.operation !== "switch") rejections.push(`constraint_missing_for_replace:${kind}`);
    const parsedPrice = parseNigerianPriceConstraint(input.message);
    if (kind === "minimum_price_naira" && parsedPrice?.minimumPriceNaira !== undefined && parsedPrice.minimumPriceNaira !== constraint.value) {
      rejections.push("minimum_price_conflicts_with_deterministic_parser");
    }
    if (kind === "maximum_price_naira" && parsedPrice?.maximumPriceNaira !== undefined && parsedPrice.maximumPriceNaira !== constraint.value) {
      rejections.push("maximum_price_conflicts_with_deterministic_parser");
    }
    stateChanges.push({ operation: "set", path: constraintPath(kind), value: String(constraint.value) });
    setConstraintEntity(entities, kind, constraint.value);
  }

  const hasReadAct = buyerActionGoal
    ? delta.dialogueActs.some((act) => act === "select" || act === "confirm" || act === "cancel" || act === "resume_goal")
    : sellerActionGoal
      ? delta.dialogueActs.includes("confirm")
      : humanSupportGoal
      ? delta.dialogueActs.includes("request_support")
      : privacyDeletionGoal
      ? delta.dialogueActs.includes("confirm")
      : orderTrackingGoal || buyerPreActionGoal || sellerOrderGoal || sellerPayoutGoal || sellerCustomerGoal || sellerWorkspaceStatusGoal || sellerProductGoal
        ? delta.dialogueActs.includes("ask") || ((!sellerPayoutGoal) && delta.dialogueActs.includes("select")) || delta.dialogueActs.includes("resume_goal")
        : delta.dialogueActs.includes("search");
  if (delta.clarification === "proceed" && !hasReadAct) rejections.push(sellerActionGoal ? "proceed_requires_seller_action_confirmation_act" : humanSupportGoal ? "proceed_requires_human_support_act" : privacyDeletionGoal ? "proceed_requires_privacy_deletion_intake_act" : buyerActionGoal ? "proceed_requires_buyer_action_act" : buyerPreActionGoal ? "proceed_requires_buyer_pre_action_read_act" : sellerProductGoal ? "proceed_requires_seller_product_read_act" : sellerWorkspaceStatusGoal ? "proceed_requires_seller_workspace_status_read_act" : sellerCustomerGoal ? "proceed_requires_seller_customer_read_act" : sellerPayoutGoal ? "proceed_requires_seller_payout_read_act" : sellerOrderGoal ? "proceed_requires_seller_order_read_act" : orderTrackingGoal ? "proceed_requires_tracking_read_act" : "proceed_requires_search_act");
  if (rejections.length > 0) {
    const uniqueRejections = [...new Set(rejections)];
    return {
      applied: false,
      version: DIALOGUE_POLICY_VERSION,
      trace: {
        ...input.trace,
        semanticDelta: delta,
        dialoguePolicyVersion: DIALOGUE_POLICY_VERSION,
        dialoguePolicyApplied: false,
        dialoguePolicyRejections: uniqueRejections,
      },
      rejections: uniqueRejections,
    };
  }

  const requiredTools = delta.clarification === "proceed"
    ? [...new Set([...input.trace.requiredTools, expectedTool])]
    : input.trace.requiredTools;
  const trace: ConversationDecisionTrace = {
    ...input.trace,
    entities,
    proposedStateChanges: dedupeStateChanges([...input.trace.proposedStateChanges, ...stateChanges]),
    requiredTools,
    missingInformation: delta.clarification === "proceed" ? [] : input.trace.missingInformation,
    semanticDelta: delta,
    dialoguePolicyVersion: DIALOGUE_POLICY_VERSION,
    dialoguePolicyApplied: true,
    dialoguePolicyRejections: [],
  };
  return {
    applied: true,
    version: DIALOGUE_POLICY_VERSION,
    acceptedDelta: delta,
    trace,
    needsClarification: delta.clarification !== "proceed",
    clarificationQuestion: delta.clarification === "proceed" ? "" : undefined,
    // A switch only replaces something when a search came before it.
    notice: policyNotice(delta, input.previousOutcome !== undefined || input.currentState.buyer.productQuery !== undefined),
    rejections: [],
  };
}

export const COMMERCE_DIALOGUE_POLICY_REGISTRATION = defineDomainPolicyRegistration<
  "commerce",
  "buyer_discovery",
  Parameters<typeof applyCommerceBuyerDiscoveryDialoguePolicy>[0],
  DialoguePolicyResult
>({
  schemaVersion: "neo-domain-policy-registration-v1",
  domain: "commerce",
  policyVersion: DIALOGUE_POLICY_VERSION,
  policies: { buyer_discovery: applyCommerceBuyerDiscoveryDialoguePolicy },
});

export function applyBuyerDiscoveryDialoguePolicy(
  input: Parameters<typeof applyCommerceBuyerDiscoveryDialoguePolicy>[0],
): DialoguePolicyResult {
  return evaluateDomainPolicy(COMMERCE_DIALOGUE_POLICY_REGISTRATION, "commerce", "buyer_discovery", input);
}

export const POLICY_CONSTRAINT_KINDS = [
  "product", "size", "colour", "quantity", "minimum_price_naira", "maximum_price_naira", "location", "delivery_timing",
] as const;
export type PolicyConstraintKind = (typeof POLICY_CONSTRAINT_KINDS)[number];

const CONSTRAINT_PATHS: Record<PolicyConstraintKind, ConversationStatePath> = {
  product: "buyer.productQuery",
  size: "buyer.size",
  colour: "buyer.colour",
  quantity: "buyer.quantity",
  minimum_price_naira: "buyer.minimumPriceNaira",
  maximum_price_naira: "buyer.maximumPriceNaira",
  location: "buyer.location",
  delivery_timing: "buyer.deliveryTiming",
};

function constraintPath(kind: PolicyConstraintKind): ConversationStatePath {
  return CONSTRAINT_PATHS[kind];
}

function constraintValue(state: CommerceSessionState, kind: PolicyConstraintKind): string | number | undefined {
  return {
    product: state.buyer.productQuery,
    size: state.buyer.size,
    colour: state.buyer.colour,
    quantity: state.buyer.quantity,
    minimum_price_naira: state.buyer.minimumPriceNaira,
    maximum_price_naira: state.buyer.maximumPriceNaira,
    location: state.buyer.location,
    delivery_timing: state.buyer.deliveryTiming,
  }[kind];
}

function setConstraintEntity(entities: ConversationEntities, kind: PolicyConstraintKind, value: string | number): void {
  const key = {
    product: "productQuery",
    size: "size",
    colour: "colour",
    quantity: "quantity",
    minimum_price_naira: "minimumPriceNaira",
    maximum_price_naira: "maximumPriceNaira",
    location: "location",
    delivery_timing: "deliveryTiming",
  }[kind] as keyof ConversationEntities;
  (entities as Record<string, unknown>)[key] = value;
}

function deleteConstraintEntity(entities: ConversationEntities, kind: PolicyConstraintKind): void {
  const key = {
    product: "productQuery",
    size: "size",
    colour: "colour",
    quantity: "quantity",
    minimum_price_naira: "minimumPriceNaira",
    maximum_price_naira: "maximumPriceNaira",
    location: "location",
    delivery_timing: "deliveryTiming",
  }[kind] as keyof ConversationEntities;
  delete entities[key];
}

function validConstraintValue(kind: PolicyConstraintKind, value: string | number): boolean {
  if (kind === "quantity") return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= 100;
  if (kind === "minimum_price_naira" || kind === "maximum_price_naira") {
    return Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= 10_000_000_000;
  }
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 160;
}

function sameValue(left: string | number | undefined, right: string | number): boolean {
  return typeof left === "string" && typeof right === "string"
    ? normalize(left) === normalize(right)
    : left === right;
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function dedupeStateChanges(changes: ConversationStateChange[]): ConversationStateChange[] {
  const byPath = new Map<ConversationStatePath, ConversationStateChange>();
  for (const change of changes) byPath.set(change.path, change);
  return [...byPath.values()];
}

function policyNotice(delta: SemanticTurnDelta, searchedBefore: boolean): string | undefined {
  if (delta.dialogueActs.includes("relax")) {
    const priceRelaxed = delta.constraints.some((constraint) => (constraint.operation === "relax" || constraint.operation === "remove") && (constraint.kind === "minimum_price_naira" || constraint.kind === "maximum_price_naira"));
    return priceRelaxed ? "I widened the search without the previous price limit." : "I widened the search without the previous limit.";
  }
  if (delta.dialogueActs.includes("switch_goal")) return searchedBefore ? "I started a fresh search for the new product." : undefined;
  if (delta.dialogueActs.includes("correct")) return "I corrected the product and searched again.";
  // Changing the product is a new search, and the result already names it; only a changed detail updates the earlier one.
  if (delta.dialogueActs.includes("replace")) {
    const detailChanged = delta.constraints.some((constraint) => constraint.operation === "replace" && constraint.kind !== "product");
    return searchedBefore && detailChanged ? "I updated the search and checked again." : undefined;
  }
  if (delta.dialogueActs.includes("refine")) return "I refined the search with the new detail.";
  if (delta.goal.type === "buyer_product_discovery" && delta.goal.operation === "start") return "I’ll help you find that.";
  return undefined;
}
