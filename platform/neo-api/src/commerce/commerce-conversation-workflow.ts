import type { ConversationIntentType, ConversationToolName } from "../shared/conversation-state";
import {
  defineDomainWorkflowRegistration,
  deriveDomainGoalProgress,
  type DomainToolOutcome,
} from "../shared/platform/domain-workflow";

export const COMMERCE_GOAL_OWNERSHIP = {
  executionProgress: "conversation_goals",
  checkpointMemory: "conversation_shadow_goals",
  rule: "checkpoint_memory_requires_independent_action_authority",
} as const;

export type CommerceDurableGoalType = Exclude<ConversationIntentType, "general_conversation" | "unknown">;
export type CommerceReferenceType = "previous_response" | "active_goal" | "last_result_set" | "last_failed_search";
export type CommerceReferenceTarget = {
  type: "product" | "cart" | "order" | "merchant" | "seller_order" | "seller_customer" | "saved_intent" | "goal";
  id: string;
};
export type CommerceWorkflowMemory = {
  referenceType: CommerceReferenceType;
  target: CommerceReferenceTarget;
  label?: string;
  status: "active" | "expired";
};

const GOAL_TOOLS: Record<CommerceDurableGoalType, ConversationToolName[]> = {
  search_products: ["search_products", "check_inventory"],
  search_group_deals: ["search_active_group_deals"],
  join_group_deal: ["join_group_deal"],
  select_product: ["get_product_details", "check_inventory"],
  modify_cart: ["update_buyer_cart"],
  ask_product_question: ["get_product_details"],
  ask_delivery_question: ["get_delivery_options"],
  ask_trust_question: ["get_seller_reputation"],
  read_buyer_pre_action: ["get_buyer_saved_cart", "get_buyer_pending_checkout"],
  start_checkout: ["accept_checkout_quote", "create_order", "initiate_payment"],
  track_order: ["get_order_status"],
  read_seller_orders: ["list_seller_orders", "get_seller_order"],
  read_seller_payouts: ["get_seller_payout_summary"],
  read_seller_customers: ["list_seller_customers", "get_seller_customer"],
  read_seller_workspace_status: ["get_seller_workspace_status"],
  read_seller_products: ["list_seller_catalogue", "get_seller_product_draft"],
  seller_attention_reads: ["get_seller_attention_summary"],
  buyer_order_history_reads: ["list_buyer_orders", "get_reorder_candidate"],
  buyer_reorder_action: ["get_reorder_candidate", "create_reorder_cart"],
  buyer_saved_intent_management: ["list_buyer_saved_intents", "save_buyer_intent", "remove_buyer_saved_intent", "set_buyer_notification_consent"],
  seller_registration_action: ["create_seller_workspace"],
  seller_product_publication_action: ["publish_seller_product"],
  seller_order_fulfilment_action: [
    "seller_order_confirm_stock",
    "seller_order_mark_preparing",
    "seller_order_mark_ready",
    "seller_order_request_dispatch",
    "seller_order_confirm_dispatch",
    "seller_order_complete_order",
  ],
  seller_customer_follow_up_action: ["queue_seller_customer_follow_up"],
  seller_protected_handoff_action: ["open_seller_protected_handoff"],
  cancel_order: ["get_order_status", "cancel_order"],
  request_refund: ["get_order_status", "request_refund"],
  create_review: ["get_order_status", "create_review"],
  seller_action: [],
  privacy_request: ["record_privacy_request"],
  human_support_request: ["request_human_support"],
};

export const COMMERCE_BUYER_GOAL_TYPES: CommerceDurableGoalType[] = [
  "search_products",
  "search_group_deals",
  "join_group_deal",
  "select_product",
  "modify_cart",
  "ask_product_question",
  "ask_delivery_question",
  "ask_trust_question",
  "read_buyer_pre_action",
  "start_checkout",
  "buyer_order_history_reads",
  "buyer_reorder_action",
  "buyer_saved_intent_management",
];

export const COMMERCE_CONVERSATION_WORKFLOW = defineDomainWorkflowRegistration<
  "commerce",
  CommerceDurableGoalType,
  ConversationToolName,
  CommerceReferenceType,
  CommerceReferenceTarget,
  CommerceWorkflowMemory
>({
  schemaVersion: "neo-domain-workflow-registration-v1",
  domain: "commerce",
  workflowVersion: "neo-commerce-workflow-v1",
  goalVersion: "neo-goal-v1",
  referenceVersion: "neo-bounded-reference-v5",
  memoryVersion: "neo-conversation-shadow-v1",
  goals: Object.fromEntries(
    (Object.entries(GOAL_TOOLS) as Array<[CommerceDurableGoalType, ConversationToolName[]]>).map(([type, requiredTools]) => [
      type,
      { type, requiredTools, resumePolicy: "resume_if_fresh_then_revalidate" as const },
    ]),
  ) as Record<CommerceDurableGoalType, {
    type: CommerceDurableGoalType;
    requiredTools: ConversationToolName[];
    resumePolicy: "resume_if_fresh_then_revalidate";
  }>,
  normalizeStatus: (status) => {
    if (status === "active") return "active";
    if (status === "pending") return "pending";
    if (status === "suspended") return "suspended";
    if (status === "escalated") return "escalated";
    if (status === "completed") return "completed";
    if (status === "cancelled" || status === "abandoned" || status === "expired") return "cancelled";
    throw new Error(`Unsupported Commerce goal status: ${status}.`);
  },
  resolveReference: (type, message, memory) => {
    const normalized = message.trim().toLowerCase();
    const match = [...memory].reverse().find((item) => item.status === "active"
      && item.referenceType === type
      && (!item.label || normalized.includes(item.label.toLowerCase())));
    return match?.target;
  },
  redactMemory: (memory) => ({
    ...memory,
    ...(memory.label ? { label: memory.label.trim().slice(0, 120) } : {}),
  }),
});

export function commerceGoalRequiredTools(type: CommerceDurableGoalType): ConversationToolName[] {
  return COMMERCE_CONVERSATION_WORKFLOW.goals[type].requiredTools;
}

export function deriveCommerceGoalProgress<TFact>(input: {
  goalType: CommerceDurableGoalType;
  requestedTools: ConversationToolName[];
  outcomes: Array<DomainToolOutcome<ConversationToolName, TFact>>;
  completedWithoutTools?: boolean;
}) {
  return deriveDomainGoalProgress(COMMERCE_CONVERSATION_WORKFLOW, input);
}
