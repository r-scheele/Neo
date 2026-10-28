import type { ConversationToolName } from "../shared/conversation-state";
import {
  defineDomainToolRegistration,
  type DomainToolDefinition,
} from "../shared/platform/domain-tools";

export type ConversationToolKind = "read" | "action";
export type ConversationToolAuthorization = "public" | "verified_buyer" | "verified_seller" | "pending_action" | "verified_identity" | "verified_requester";
export type ConversationToolConfirmation = "none" | "pending_action";
export type ConversationToolIdempotency = "read_only" | "pending_action" | "unique_subject" | "unique_session_requester";

export const CONVERSATION_TOOL_REGISTRY_VERSION = "neo-conversation-tools-v23" as const;
export const COMMERCE_CONVERSATION_DOMAIN_ADAPTER_VERSION = "neo-commerce-conversation-domain-v1" as const;
export const COMMERCE_CONVERSATION_TOOL_RESULT_SCHEMA_VERSION = "neo-conversation-tool-results-v23" as const;

export type ConversationToolDefinition = DomainToolDefinition<
  ConversationToolName,
  ConversationToolAuthorization,
  ConversationToolConfirmation,
  ConversationToolIdempotency
>;

const tool = (
  kind: ConversationToolKind,
  dependencies: ConversationToolName[],
  authorization: ConversationToolAuthorization,
  confirmation: ConversationToolConfirmation,
  idempotency: ConversationToolIdempotency,
): ConversationToolDefinition => ({
  kind,
  dependencies,
  authorization,
  confirmation,
  idempotency,
  resultSchemaVersion: COMMERCE_CONVERSATION_TOOL_RESULT_SCHEMA_VERSION,
});

export const CONVERSATION_TOOL_REGISTRY: Record<ConversationToolName, ConversationToolDefinition> = {
  search_products: tool("read", [], "public", "none", "read_only"),
  search_active_group_deals: tool("read", [], "public", "none", "read_only"),
  join_group_deal: tool("action", [], "pending_action", "pending_action", "pending_action"),
  get_product_details: tool("read", [], "public", "none", "read_only"),
  check_inventory: tool("read", [], "public", "none", "read_only"),
  get_delivery_options: tool("read", ["get_product_details", "check_inventory"], "public", "none", "read_only"),
  get_seller_reputation: tool("read", [], "public", "none", "read_only"),
  get_buyer_saved_cart: tool("read", [], "verified_buyer", "none", "read_only"),
  get_buyer_pending_checkout: tool("read", [], "verified_buyer", "none", "read_only"),
  update_buyer_cart: tool("action", [], "verified_buyer", "none", "unique_subject"),
  accept_checkout_quote: tool("action", [], "verified_buyer", "none", "unique_subject"),
  get_order_status: tool("read", [], "verified_buyer", "none", "read_only"),
  get_seller_attention_summary: tool("read", [], "verified_seller", "none", "read_only"),
  list_buyer_orders: tool("read", [], "verified_buyer", "none", "read_only"),
  get_reorder_candidate: tool("read", ["list_buyer_orders"], "verified_buyer", "none", "read_only"),
  create_reorder_cart: tool("action", ["get_reorder_candidate"], "verified_buyer", "none", "unique_subject"),
  list_buyer_saved_intents: tool("read", [], "verified_buyer", "none", "read_only"),
  save_buyer_intent: tool("action", [], "verified_buyer", "none", "unique_subject"),
  remove_buyer_saved_intent: tool("action", ["list_buyer_saved_intents"], "verified_buyer", "none", "unique_subject"),
  set_buyer_notification_consent: tool("action", [], "verified_buyer", "none", "unique_subject"),
  list_seller_orders: tool("read", [], "verified_seller", "none", "read_only"),
  get_seller_order: tool("read", [], "verified_seller", "none", "read_only"),
  get_seller_payout_summary: tool("read", [], "verified_seller", "none", "read_only"),
  list_seller_customers: tool("read", [], "verified_seller", "none", "read_only"),
  get_seller_customer: tool("read", [], "verified_seller", "none", "read_only"),
  get_seller_workspace_status: tool("read", [], "verified_seller", "none", "read_only"),
  list_seller_catalogue: tool("read", [], "verified_seller", "none", "read_only"),
  get_seller_product_draft: tool("read", [], "verified_seller", "none", "read_only"),
  create_seller_workspace: tool("action", [], "verified_identity", "none", "unique_subject"),
  publish_seller_product: tool("action", [], "verified_seller", "none", "unique_subject"),
  seller_order_confirm_stock: tool("action", [], "verified_seller", "none", "unique_subject"),
  seller_order_mark_preparing: tool("action", [], "verified_seller", "none", "unique_subject"),
  seller_order_mark_ready: tool("action", [], "verified_seller", "none", "unique_subject"),
  seller_order_request_dispatch: tool("action", [], "verified_seller", "none", "unique_subject"),
  seller_order_confirm_dispatch: tool("action", [], "verified_seller", "none", "unique_subject"),
  seller_order_complete_order: tool("action", [], "verified_seller", "none", "unique_subject"),
  queue_seller_customer_follow_up: tool("action", [], "verified_seller", "none", "unique_subject"),
  open_seller_protected_handoff: tool("action", [], "verified_seller", "none", "unique_subject"),
  create_order: tool("action", ["get_product_details", "check_inventory", "get_delivery_options"], "pending_action", "pending_action", "pending_action"),
  initiate_payment: tool("action", ["create_order"], "pending_action", "pending_action", "pending_action"),
  cancel_order: tool("action", ["get_order_status"], "pending_action", "pending_action", "pending_action"),
  request_refund: tool("action", ["get_order_status"], "pending_action", "pending_action", "pending_action"),
  create_review: tool("action", ["get_order_status"], "verified_buyer", "none", "unique_subject"),
  open_return_case: tool("action", ["get_order_status"], "verified_buyer", "none", "unique_subject"),
  record_privacy_request: tool("action", [], "verified_identity", "none", "unique_subject"),
  request_human_support: tool("action", [], "verified_requester", "none", "unique_session_requester"),
};

export const COMMERCE_CONVERSATION_TOOL_REGISTRATION = defineDomainToolRegistration({
  domain: "commerce",
  adapterVersion: COMMERCE_CONVERSATION_DOMAIN_ADAPTER_VERSION,
  registryVersion: CONVERSATION_TOOL_REGISTRY_VERSION,
  tools: CONVERSATION_TOOL_REGISTRY,
});
