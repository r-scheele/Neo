import type { SemanticTurnDelta } from "./conversation-policy";
import type { HumanSupportActionFact, OrderStatusToolFact, PrivacyDeletionActionFact, SellerCatalogueListToolFact, SellerCustomerDetailToolFact, SellerCustomerListToolFact, SellerOrderDetailToolFact, SellerOrderListToolFact, SellerPayoutSummaryToolFact, SellerProductDraftToolFact, SellerWorkspaceStatusToolFact } from "./conversation-plan";
import type { SellerCustomerFollowUpActionFact, SellerOrderFulfilmentActionFact, SellerProductPublicationActionFact, SellerProtectedHandoffActionFact, SellerRegistrationActionFact } from "../commerce/seller-conversation-actions";
import { composeDomainResponse, defineDomainResponseRegistration } from "./platform/domain-response";

/** For replies that cannot tell whether a person was asked for. The quoted words open a case without a model. */
export const REACH_A_PERSON = "To reach a person on the Neo team, send \"talk to support\".";

export const GROUNDED_RESPONSE_COMPOSER_VERSION = "neo-grounded-response-v5" as const;

export type GroundedResponsePurpose =
  | "clarification"
  | "catalogue_results"
  | "catalogue_no_results"
  | "selection_unavailable"
  | "selection_required"
  | "product_selected"
  | "product_context"
  | "product_image"
  | "group_deal_result"
  | "group_deal_no_results"
  | "group_deal_participation_confirmation"
  | "group_deal_participation_result"
  | "group_deal_participation_recovery"
  | "order_tracking_result"
  | "order_tracking_reference_required"
  | "order_tracking_selection_required"
  | "order_tracking_access_denied"
  | "order_remedy_reference_required"
  | "order_remedy_access_denied"
  | "order_remedy_ineligible"
  | "order_remedy_invalid"
  | "order_cancellation_confirmation"
  | "order_cancellation_result"
  | "refund_request_confirmation"
  | "refund_request_result"
  | "order_review_result"
  | "order_review_ineligible"
  | "order_review_access_denied"
  | "seller_order_list"
  | "seller_order_detail"
  | "seller_orders_empty"
  | "seller_order_selection_required"
  | "seller_order_stale"
  | "seller_order_access_denied"
  | "seller_payout_summary"
  | "seller_payouts_empty"
  | "seller_payout_stale"
  | "seller_payout_access_denied"
  | "seller_customer_list"
  | "seller_customer_detail"
  | "seller_customers_empty"
  | "seller_customer_selection_required"
  | "seller_customer_stale"
  | "seller_customer_access_denied"
  | "seller_workspace_status"
  | "seller_workspace_stale"
  | "seller_workspace_access_denied"
  | "seller_catalogue_list"
  | "seller_catalogue_empty"
  | "seller_product_draft"
  | "seller_product_stale"
  | "seller_product_access_denied"
  | "privacy_deletion_intake_recorded"
  | "privacy_deletion_intake_duplicate"
  | "human_support_opened"
  | "human_support_already_open"
  | "seller_registration_completed"
  | "seller_product_published"
  | "seller_order_action_completed"
  | "seller_customer_follow_up_queued"
  | "seller_customer_follow_up_reconciling"
  | "seller_customer_follow_up_failed"
  | "seller_customer_follow_up_delivered"
  | "seller_protected_handoff_ready"
  | "seller_attention_list"
  | "seller_attention_empty"
  | "buyer_order_history_list"
  | "buyer_order_history_empty"
  | "buyer_reorder_candidate"
  | "buyer_reorder_selection_required"
  | "buyer_reorder_cart_created"
  | "buyer_saved_intents_list"
  | "buyer_saved_intents_empty"
  | "buyer_saved_intent_updated"
  | "buyer_notification_consent_updated"
  | "buyer_post_purchase_menu"
  | "goal_completed"
  | "goal_abandoned"
  | "goal_terminal_unavailable"
  | "checkout_cancelled"
  | "checkout_recovery"
  | "checkout_address_required"
  | "checkout_confirmation"
  | "checkout_reconfirmation"
  | "checkout_payment_pending"
  | "external_supply_results"
  | "external_checkout_route"
  | "stale_reference"
  | "tool_unavailable"
  | "model_unavailable";

export type GroundedResponseRecovery =
  | "none"
  | "ask_product"
  | "change_search_or_browse"
  | "choose_current_option_or_search"
  | "choose_exact_product"
  | "resume_checkout"
  | "correct_cart"
  | "review_confirmation"
  | "complete_payment"
  | "refresh_search"
  | "retry_search"
  | "retry_request"
  | "provide_order_reference"
  | "retry_owned_order_reference"
  | "review_group_deal_confirmation"
  | "restart_group_deal_participation"
  | "choose_seller_order"
  | "restart_seller_order_read"
  | "restart_seller_payout_read"
  | "choose_seller_customer"
  | "restart_seller_customer_read"
  | "restart_seller_workspace_status_read"
  | "restart_seller_product_read"
  | "review_privacy_deletion_policy"
  | "track_privacy_deletion_request"
  | "wait_for_human_support"
  | "continue_or_wait_for_human_support"
  | "wait_for_provider_confirmation"
  | "refresh_seller_order"
  | "choose_recent_order"
  | "review_reorder"
  | "review_saved_intents"
  | "review_seller_attention";

export type GroundedResponseNextStep =
  | "none"
  | "provide_product_or_browse"
  | "compare_and_select"
  | "add_catalogue_cart"
  | "open_buyer_checkout_flow"
  | "change_search_or_browse"
  | "choose_option_or_new_search"
  | "choose_exact_product"
  | "add_to_cart"
  | "continue_checkout"
  | "continue_external_checkout"
  | "send_single_shop_cart"
  | "add_delivery_address"
  | "confirm_or_cancel"
  | "pay_or_wait_for_link"
  | "retry_checkout"
  | "search_again"
  | "retry_search"
  | "retry_request"
  | "open_secure_tracking"
  | "provide_order_reference"
  | "confirm_group_deal_participation"
  | "wait_for_group_deal_threshold"
  | "review_group_deal_order"
  | "choose_seller_order"
  | "review_seller_order"
  | "review_seller_payouts"
  | "choose_seller_customer"
  | "review_seller_customer"
  | "review_seller_workspace"
  | "review_seller_catalogue"
  | "resume_seller_product_draft"
  | "review_privacy_deletion_policy"
  | "view_privacy_request_status"
  | "wait_for_human_support"
  | "continue_or_wait_for_human_support"
  | "confirm_stock"
  | "mark_preparing"
  | "mark_ready"
  | "request_dispatch"
  | "confirm_dispatch"
  | "wait_for_delivery"
  | "refresh_seller_order"
  | "choose_recent_order"
  | "review_reorder"
  | "review_saved_intents"
  | "review_seller_attention";

export type GroundedResponseSurface = "text" | "category_list" | "option_list" | "product_list" | "image" | "cta_url" | "flow" | "buttons";

export type GroundedResponseFact = {
  source: "tool" | "session" | "policy" | "runtime";
  sourceId: string;
  kind: string;
  value: unknown;
};

export type GroundedBuyerDiscoveryResponse = {
  version: typeof GROUNDED_RESPONSE_COMPOSER_VERSION;
  purpose: GroundedResponsePurpose;
  acknowledgment?: string;
  groundedFacts: GroundedResponseFact[];
  recovery: GroundedResponseRecovery;
  nextStep: GroundedResponseNextStep;
  surface: GroundedResponseSurface;
  body: string;
};

export type GroundedCatalogueMatch = {
  productId: string;
  variantId: string;
  title: string;
  price: number;
  availableForSale: number;
};

export type GroundedWorkflowResponseInput = {
  purpose: Exclude<GroundedResponsePurpose,
    | "clarification"
    | "catalogue_results"
    | "catalogue_no_results"
    | "selection_unavailable"
    | "order_tracking_result"
    | "order_tracking_reference_required"
    | "order_tracking_selection_required"
    | "order_tracking_access_denied"
    | "seller_order_list"
    | "seller_order_detail"
    | "seller_orders_empty"
    | "seller_order_selection_required"
    | "seller_order_stale"
    | "seller_order_access_denied"
    | "seller_payout_summary"
    | "seller_payouts_empty"
    | "seller_payout_stale"
    | "seller_payout_access_denied"
    | "seller_workspace_status"
    | "seller_workspace_stale"
    | "seller_workspace_access_denied"
    | "seller_catalogue_list"
    | "seller_catalogue_empty"
    | "seller_product_draft"
    | "seller_product_stale"
    | "seller_product_access_denied"
    | "stale_reference"
    | "tool_unavailable"
    | "model_unavailable">;
  groundedFacts: GroundedResponseFact[];
  recovery: GroundedResponseRecovery;
  nextStep: GroundedResponseNextStep;
  surface: GroundedResponseSurface;
  body: string;
  acknowledgment?: string;
};

function composeGroundedWorkflowResponseImpl(input: GroundedWorkflowResponseInput): GroundedBuyerDiscoveryResponse {
  if (input.groundedFacts.length === 0) throw new Error("Grounded workflow response requires at least one fact.");
  const body = normalizedBody(input.body);
  const acknowledgment = normalizedAcknowledgment(input.acknowledgment);
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    ...(acknowledgment ? { acknowledgment } : {}),
    groundedFacts: input.groundedFacts,
    recovery: input.recovery,
    nextStep: input.nextStep,
    surface: input.surface,
    body,
  };
}

function composeGroundedPrivacyDeletionResponseImpl(input: { fact: PrivacyDeletionActionFact }): GroundedBuyerDiscoveryResponse {
  const { fact } = input;
  const authorization = fact.authorization;
  if (authorization.kind !== "verified_identity"
    || !authorization.chatSessionId
    || authorization.actorUserId !== authorization.sessionUserId
    || authorization.actorUserId !== authorization.subjectUserId) {
    throw new Error("Grounded privacy deletion intake requires an exact verified subject.");
  }
  if (!/^NEO-PRIV-[A-F0-9]{16}$/.test(fact.confirmationReference)
    || (fact.status !== "pending" && fact.status !== "in_review")
    || fact.expectedHandling !== "admin_review_required"
    || !/retain/i.test(fact.retentionDisclosure)) {
    throw new Error("Grounded privacy deletion intake requires current request and retention evidence.");
  }
  const purpose = fact.duplicate ? "privacy_deletion_intake_duplicate" : "privacy_deletion_intake_recorded";
  const prefix = fact.duplicate ? "Your deletion request is already open" : "Your deletion request is recorded";
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose,
    groundedFacts: [{ source: "tool", sourceId: "record_privacy_request", kind: "authorized_privacy_deletion_intake", value: fact }],
    recovery: "track_privacy_deletion_request",
    nextStep: "view_privacy_request_status",
    surface: "buttons",
    body: `${prefix}. Reference ${fact.confirmationReference}. This records an intake request for admin review; it does not mean your data has already been deleted. Neo normally reviews eligible requests within 30 days. ${fact.retentionDisclosure}`,
  };
}

function composeGroundedHumanSupportResponseImpl(input: { fact: HumanSupportActionFact }): GroundedBuyerDiscoveryResponse {
  const { fact } = input;
  const authorization = fact.authorization;
  if (authorization.kind !== "verified_requester"
    || !authorization.chatSessionId
    || authorization.actorUserId !== authorization.sessionUserId
    || authorization.actorUserId !== authorization.requesterUserId) {
    throw new Error("Grounded human support response requires an exact verified requester.");
  }
  if (!/^NEO-SUP-[A-F0-9]{10}$/.test(fact.supportReference)
    || (fact.status !== "open" && fact.status !== "assigned")
    || !Number.isFinite(Date.parse(fact.slaDueAt))
    || (fact.slaStatus !== "within_sla" && fact.slaStatus !== "overdue")
    || fact.transcriptCheckpoint.messageCount < 1
    || !fact.transcriptCheckpoint.lastMessageId
    || !["none", "subject", "conversation"].includes(fact.automationScope)
    || !["support_review_in_parallel", "subject_review_required", "assigned_admin_resume_required"].includes(fact.expectedHandling)
    || (fact.automationScope === "conversation" && (fact.automationStatus !== "paused" || fact.expectedHandling !== "assigned_admin_resume_required"))
    || (fact.automationScope === "subject" && (fact.automationStatus !== "active" || fact.expectedHandling !== "subject_review_required"))
    || (fact.automationScope === "none" && (fact.automationStatus !== "active" || fact.expectedHandling !== "support_review_in_parallel"))) {
    throw new Error("Grounded human support response requires current case, SLA, transcript, and consistent automation-scope evidence.");
  }
  const purpose = fact.duplicate ? "human_support_already_open" : "human_support_opened";
  const caseState = fact.duplicate
    ? `Your support case ${fact.supportReference} is still ${fact.status}. I added this message to its transcript.`
    : `I opened support case ${fact.supportReference}.`;
  const sla = fact.slaStatus === "overdue"
    ? "The case is past its current support SLA and remains queued for human review."
    : "The case is within the current support SLA.";
  const handling = fact.automationScope === "conversation"
    ? "Automated commerce is paused until an assigned support admin reviews the conversation and explicitly resumes it."
    : fact.automationScope === "subject"
      ? "Only the affected support request is paused. You can keep using Neo while support reviews it."
      : "Support is reviewing this in parallel. You can keep using Neo.";
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose,
    groundedFacts: [{ source: "tool", sourceId: "request_human_support", kind: "authorized_human_support_case", value: fact }],
    recovery: fact.automationScope === "conversation" ? "wait_for_human_support" : "continue_or_wait_for_human_support",
    nextStep: fact.automationScope === "conversation" ? "wait_for_human_support" : "continue_or_wait_for_human_support",
    surface: "text",
    body: `${caseState} ${sla} ${handling}`,
  };
}

function composeGroundedSellerActionResponseImpl(input:
  | { purpose: "seller_registration_completed"; tool: "create_seller_workspace"; fact: SellerRegistrationActionFact; body: string }
  | { purpose: "seller_product_published"; tool: "publish_seller_product"; fact: SellerProductPublicationActionFact; body: string }
  | { purpose: "seller_order_action_completed"; tool: `seller_order_${SellerOrderFulfilmentActionFact["action"]}`; fact: SellerOrderFulfilmentActionFact; body: string }
  | { purpose: "seller_customer_follow_up_queued" | "seller_customer_follow_up_reconciling" | "seller_customer_follow_up_failed" | "seller_customer_follow_up_delivered"; tool: "queue_seller_customer_follow_up"; fact: SellerCustomerFollowUpActionFact; body: string }
  | { purpose: "seller_protected_handoff_ready"; tool: "open_seller_protected_handoff"; fact: SellerProtectedHandoffActionFact; body: string }
): GroundedBuyerDiscoveryResponse {
  if (input.tool === "create_seller_workspace") {
    if (input.fact.authorization.kind !== "verified_identity"
      || input.fact.authorization.actorUserId !== input.fact.authorization.subjectUserId
      || !input.fact.merchantId.trim() || !input.fact.storeId.trim()
      || input.fact.registrationSeparateFromVerification !== true) {
      throw new Error("Grounded seller registration requires exact identity-bound action evidence.");
    }
  } else if (input.tool === "publish_seller_product" && (input.fact.authorization.kind !== "verified_seller"
    || input.fact.authorization.actorUserId !== input.fact.authorization.merchantOwnerUserId
    || input.fact.authorization.merchantId !== input.fact.merchantId
    || input.fact.productStatus !== "published" || input.fact.variantStatus !== "active")) {
    throw new Error("Grounded seller product publication requires exact owner-bound action evidence.");
  } else if (input.purpose === "seller_order_action_completed" && (input.fact.authorization.kind !== "verified_seller"
    || input.fact.authorization.actorUserId !== input.fact.authorization.merchantOwnerUserId
    || input.fact.authorization.merchantId !== input.fact.merchantId
    || input.tool !== `seller_order_${input.fact.action}` || !input.fact.orderId.trim())) {
    throw new Error("Grounded seller fulfilment requires exact owner-bound order action evidence.");
  } else if (input.tool === "queue_seller_customer_follow_up" && (input.fact.authorization.kind !== "verified_seller"
    || input.fact.authorization.actorUserId !== input.fact.authorization.merchantOwnerUserId
    || input.fact.authorization.merchantId !== input.fact.merchantId
    || input.purpose !== `seller_customer_follow_up_${input.fact.deliveryState}`
    || (input.fact.deliveryState === "delivered" && !/^[0-9a-f]{64}$/i.test(input.fact.providerReferenceDigest ?? ""))
    || input.fact.unrelatedBuyerSessionCreated !== false)) {
    throw new Error("Grounded seller follow-up requires exact owner-bound provider-state evidence.");
  } else if (input.purpose === "seller_protected_handoff_ready" && (input.fact.authorization.kind !== "verified_seller"
    || input.fact.authorization.actorUserId !== input.fact.authorization.merchantOwnerUserId
    || input.fact.authorization.merchantId !== input.fact.merchantId || input.fact.explicitConsent !== true
    || !input.fact.actionKey?.trim()
    || input.fact.scope !== "protected_identity_and_payout"
    || input.fact.protectedDestinations.identityVerification !== "/seller/payout-verification"
    || input.fact.protectedDestinations.payoutAccount !== "/seller/settings/payouts"
    || input.fact.protectedDestinations.payoutLedger !== "/seller/payouts"
    || input.fact.transfer.confirmationRequired !== true || typeof input.fact.transfer.killSwitchEnabled !== "boolean"
    || input.fact.ledger.currency !== "NGN"
    || input.fact.secretsAcceptedInChat !== false || input.fact.providerContacted !== false || input.fact.moneyMoved !== false
    || input.fact.sandboxSuccessTreatedAsLive !== false)) {
    throw new Error("Grounded protected handoff requires exact owner-bound redacted no-provider evidence.");
  }
  const orderMetadata = input.purpose === "seller_order_action_completed"
    ? sellerOrderActionResponseMetadata(input.fact)
    : undefined;
  const followUpMetadata = input.tool === "queue_seller_customer_follow_up"
    ? input.fact.deliveryState === "delivered"
      ? { recovery: "none" as const, nextStep: "review_seller_customer" as const, surface: "text" as const }
      : input.fact.deliveryState === "failed"
        ? { recovery: "retry_request" as const, nextStep: "review_seller_customer" as const, surface: "text" as const }
        : { recovery: "wait_for_provider_confirmation" as const, nextStep: "review_seller_customer" as const, surface: "text" as const }
    : undefined;
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    groundedFacts: [{ source: "tool", sourceId: input.tool, kind: "authorized_seller_action_result", value: input.fact }],
    recovery: orderMetadata?.recovery ?? followUpMetadata?.recovery ?? "none",
    nextStep: orderMetadata?.nextStep ?? followUpMetadata?.nextStep ?? "review_seller_workspace",
    surface: orderMetadata?.surface ?? followUpMetadata?.surface ?? "text",
    body: normalizedBody(input.body),
  };
}

function sellerOrderActionResponseMetadata(fact: SellerOrderFulfilmentActionFact): {
  recovery: GroundedResponseRecovery;
  nextStep: GroundedResponseNextStep;
  surface: GroundedResponseSurface;
} {
  if (fact.providerOutcome === "queued") {
    return { recovery: "wait_for_provider_confirmation", nextStep: "refresh_seller_order", surface: "text" };
  }
  const nextSteps: Record<SellerOrderFulfilmentActionFact["action"], GroundedResponseNextStep> = {
    confirm_stock: "mark_preparing",
    mark_preparing: "mark_ready",
    mark_ready: "request_dispatch",
    request_dispatch: "confirm_dispatch",
    confirm_dispatch: "wait_for_delivery",
    complete_order: "none",
  };
  const nextStep = nextSteps[fact.action];
  return { recovery: "none", nextStep, surface: nextStep === "none" || nextStep === "wait_for_delivery" ? "text" : "buttons" };
}

function composeGroundedOrderTrackingResponseImpl(input:
  | { purpose: "order_tracking_result"; fact: OrderStatusToolFact; body: string; surface: "cta_url" | "buttons" }
  | { purpose: "order_tracking_reference_required"; blocker: "order_reference_required"; body: string }
  | { purpose: "order_tracking_selection_required"; blocker: "order_item_ambiguous" | "order_item_not_found" | "buyer_has_no_orders"; body: string }
  | { purpose: "order_tracking_access_denied"; blocker: string; body: string }
): GroundedBuyerDiscoveryResponse {
  if (input.purpose === "order_tracking_result") {
    if (input.fact.authorization.kind !== "verified_buyer"
      || !input.fact.authorization.actorUserId
      || input.fact.authorization.actorUserId !== input.fact.authorization.subjectBuyerId) {
      throw new Error("Grounded order tracking requires buyer-bound authorization evidence.");
    }
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "get_order_status", kind: "authorized_order_status", value: input.fact }],
      recovery: "none",
      nextStep: "open_secure_tracking",
      surface: input.surface,
      body: normalizedBody(input.body),
    };
  }
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    groundedFacts: [{
      source: "tool",
      sourceId: "get_order_status",
      kind: "authorized_order_status_blocked",
      value: { blocker: safeBlocker(input.blocker), factsDisclosed: false },
    }],
    recovery: input.purpose === "order_tracking_reference_required"
      ? "provide_order_reference"
      : input.purpose === "order_tracking_selection_required"
        ? input.blocker === "buyer_has_no_orders" ? "none" : "choose_recent_order"
        : "retry_owned_order_reference",
    nextStep: input.purpose === "order_tracking_selection_required"
      ? input.blocker === "buyer_has_no_orders" ? "none" : "choose_recent_order"
      : "provide_order_reference",
    surface: input.purpose === "order_tracking_selection_required"
      ? input.blocker === "buyer_has_no_orders" ? "text" : "option_list"
      : "buttons",
    body: normalizedBody(input.body),
  };
}

function composeGroundedSellerOrderResponseImpl(input:
  | { purpose: "seller_order_list"; fact: SellerOrderListToolFact; body: string }
  | { purpose: "seller_orders_empty"; fact: SellerOrderListToolFact; body: string }
  | { purpose: "seller_order_detail"; fact: SellerOrderDetailToolFact; body: string }
  | { purpose: "seller_order_selection_required"; blocker: string; body: string }
  | { purpose: "seller_order_stale"; blocker: string; body: string }
  | { purpose: "seller_order_access_denied"; blocker: string; body: string }
): GroundedBuyerDiscoveryResponse {
  if (input.purpose === "seller_order_list" || input.purpose === "seller_orders_empty") {
    assertSellerAuthorization(input.fact.authorization);
    if (input.purpose === "seller_order_list" && input.fact.orders.length === 0) {
      throw new Error("Grounded seller order list requires at least one order.");
    }
    if (input.purpose === "seller_orders_empty" && input.fact.orders.length !== 0) {
      throw new Error("Grounded seller order empty response cannot contain orders.");
    }
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "list_seller_orders", kind: "authorized_seller_order_list", value: input.fact }],
      recovery: input.purpose === "seller_order_list" ? "choose_seller_order" : "none",
      nextStep: input.purpose === "seller_order_list" ? "choose_seller_order" : "none",
      surface: input.purpose === "seller_order_list" ? "option_list" : "text",
      body: normalizedBody(input.body),
    };
  }
  if (input.purpose === "seller_order_detail") {
    assertSellerAuthorization(input.fact.authorization);
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "get_seller_order", kind: "authorized_seller_order_detail", value: input.fact }],
      recovery: "none",
      nextStep: "review_seller_order",
      surface: "buttons",
      body: normalizedBody(input.body),
    };
  }
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    groundedFacts: [{
      source: "tool",
      sourceId: input.purpose === "seller_order_selection_required" ? "list_seller_orders" : "get_seller_order",
      kind: "authorized_seller_order_read_blocked",
      value: { blocker: safeBlocker(input.blocker), factsDisclosed: false },
    }],
    recovery: input.purpose === "seller_order_selection_required" ? "choose_seller_order" : "restart_seller_order_read",
    nextStep: "choose_seller_order",
    surface: "text",
    body: normalizedBody(input.body),
  };
}

function assertSellerAuthorization(authorization: SellerOrderListToolFact["authorization"]): void {
  if (authorization.kind !== "verified_seller"
    || !authorization.actorUserId
    || authorization.actorUserId !== authorization.merchantOwnerUserId
    || !authorization.merchantId) {
    throw new Error("Grounded seller order response requires merchant-bound authorization evidence.");
  }
}

function composeGroundedSellerCustomerResponseImpl(input:
  | { purpose: "seller_customer_list"; fact: SellerCustomerListToolFact; body: string }
  | { purpose: "seller_customers_empty"; fact: SellerCustomerListToolFact; body: string }
  | { purpose: "seller_customer_detail"; fact: SellerCustomerDetailToolFact; body: string }
  | { purpose: "seller_customer_selection_required"; blocker: string; body: string }
  | { purpose: "seller_customer_stale"; blocker: string; body: string }
  | { purpose: "seller_customer_access_denied"; blocker: string; body: string }
): GroundedBuyerDiscoveryResponse {
  if (input.purpose === "seller_customer_list" || input.purpose === "seller_customers_empty") {
    assertSellerAuthorization(input.fact.authorization);
    if ((input.purpose === "seller_customers_empty") !== (input.fact.customers.length === 0)) {
      throw new Error("Grounded seller customer response does not match the merchant-scoped list outcome.");
    }
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "list_seller_customers", kind: "authorized_seller_customer_list", value: input.fact }],
      recovery: input.purpose === "seller_customer_list" ? "choose_seller_customer" : "none",
      nextStep: input.purpose === "seller_customer_list" ? "choose_seller_customer" : "none",
      surface: input.purpose === "seller_customer_list" ? "option_list" : "text",
      body: normalizedBody(input.body),
    };
  }
  if (input.purpose === "seller_customer_detail") {
    assertSellerAuthorization(input.fact.authorization);
    if (!input.fact.buyerId || !input.fact.displayName || !input.fact.buyerPhoneNumber) {
      throw new Error("Grounded seller customer detail requires a complete merchant-scoped fact.");
    }
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "get_seller_customer", kind: "authorized_seller_customer_detail", value: input.fact }],
      recovery: "none",
      nextStep: "review_seller_customer",
      surface: "buttons",
      body: normalizedBody(input.body),
    };
  }
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    groundedFacts: [{
      source: "tool",
      sourceId: input.purpose === "seller_customer_selection_required" ? "list_seller_customers" : "get_seller_customer",
      kind: "authorized_seller_customer_read_blocked",
      value: { blocker: safeBlocker(input.blocker), factsDisclosed: false },
    }],
    recovery: input.purpose === "seller_customer_selection_required" ? "choose_seller_customer" : "restart_seller_customer_read",
    nextStep: "choose_seller_customer",
    surface: "text",
    body: normalizedBody(input.body),
  };
}

function composeGroundedSellerPayoutResponseImpl(input:
  | { purpose: "seller_payout_summary"; fact: SellerPayoutSummaryToolFact; body: string }
  | { purpose: "seller_payouts_empty"; fact: SellerPayoutSummaryToolFact; body: string }
  | { purpose: "seller_payout_stale"; blocker: string; body: string }
  | { purpose: "seller_payout_access_denied"; blocker: string; body: string }
): GroundedBuyerDiscoveryResponse {
  if (input.purpose === "seller_payout_summary" || input.purpose === "seller_payouts_empty") {
    assertSellerPayoutFact(input.fact);
    const empty = input.fact.itemCount === 0 && input.fact.heldBalance === 0 && input.fact.availableBalance === 0;
    if ((input.purpose === "seller_payouts_empty") !== empty) {
      throw new Error("Grounded seller payout response does not match the persisted ledger outcome.");
    }
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "get_seller_payout_summary", kind: "authorized_seller_payout_summary", value: input.fact }],
      recovery: "none",
      nextStep: "review_seller_payouts",
      surface: "cta_url",
      body: normalizedBody(input.body),
    };
  }
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    groundedFacts: [{
      source: "tool",
      sourceId: "get_seller_payout_summary",
      kind: "authorized_seller_payout_read_blocked",
      value: { blocker: safeBlocker(input.blocker), factsDisclosed: false },
    }],
    recovery: "restart_seller_payout_read",
    nextStep: "review_seller_payouts",
    surface: "text",
    body: normalizedBody(input.body),
  };
}

function assertSellerPayoutFact(fact: SellerPayoutSummaryToolFact): void {
  assertSellerAuthorization(fact.authorization);
  const amounts = [fact.itemCount, fact.heldBalance, fact.availableBalance, ...Object.values(fact.totals), ...(fact.latestTransfer ? [fact.latestTransfer.amount] : [])];
  if (fact.currency !== "NGN" || amounts.some((amount) => !Number.isSafeInteger(amount) || amount < 0) || !fact.eligibilityReason.trim()) {
    throw new Error("Grounded seller payout response requires a valid persisted ledger fact.");
  }
  if (fact.latestTransfer && (!fact.latestTransfer.attemptId || !fact.latestTransfer.updatedAt || !["submitted", "checking", "paid", "failed", "reversed"].includes(fact.latestTransfer.status))) {
    throw new Error("Grounded seller payout response requires a valid latest transfer status.");
  }
  const eligible = fact.eligibilityStatus === "eligible";
  if ((eligible && fact.protectedDestination !== "/seller/payouts")
    || (!eligible && fact.protectedDestination !== "/seller/payout-verification")
    || (eligible && fact.availableBalance > 0 && fact.readiness !== "protected_review_required")
    || (eligible && fact.availableBalance === 0 && fact.readiness !== "no_released_balance")
    || (!eligible && fact.readiness !== "verification_required")) {
    throw new Error("Grounded seller payout response found inconsistent eligibility or readiness evidence.");
  }
}

function composeGroundedSellerWorkspaceStatusResponseImpl(input:
  | { purpose: "seller_workspace_status"; fact: SellerWorkspaceStatusToolFact; body: string }
  | { purpose: "seller_workspace_stale"; blocker: string; body: string }
  | { purpose: "seller_workspace_access_denied"; blocker: string; body: string }
): GroundedBuyerDiscoveryResponse {
  if (input.purpose === "seller_workspace_status") {
    assertSellerAuthorization(input.fact.authorization);
    if (input.fact.authorization.merchantId !== input.fact.merchantId || !input.fact.storeId || !input.fact.merchantName.trim() || !input.fact.storeName.trim()) {
      throw new Error("Grounded seller workspace status requires a complete owner-bound merchant and store fact.");
    }
    const operational = !["paused", "suspended"].includes(input.fact.merchantStatus) && !["paused", "suspended"].includes(input.fact.storeStatus);
    const shouldBeAvailable = operational && !["verified", "suspended"].includes(input.fact.verificationStatus);
    const expectedReason = !operational
      ? "workspace_inactive"
      : input.fact.verificationStatus === "verified"
        ? "already_verified"
        : input.fact.verificationStatus === "pending"
          ? "verification_pending"
          : input.fact.verificationStatus === "suspended"
            ? "verification_suspended"
            : "verification_available";
    if (input.fact.protectedNextStep.available !== shouldBeAvailable
      || (shouldBeAvailable && input.fact.protectedNextStep.destination !== "/seller/payout-verification")
      || (!shouldBeAvailable && input.fact.protectedNextStep.destination !== undefined)
      || input.fact.protectedNextStep.reason !== expectedReason) {
      throw new Error("Grounded seller workspace status found inconsistent protected next-step evidence.");
    }
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "get_seller_workspace_status", kind: "authorized_seller_workspace_status", value: input.fact }],
      recovery: "none",
      nextStep: "review_seller_workspace",
      surface: input.fact.protectedNextStep.available ? "cta_url" : "text",
      body: normalizedBody(input.body),
    };
  }
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    groundedFacts: [{ source: "tool", sourceId: "get_seller_workspace_status", kind: "authorized_seller_workspace_status_blocked", value: { blocker: safeBlocker(input.blocker), factsDisclosed: false } }],
    recovery: "restart_seller_workspace_status_read",
    nextStep: "review_seller_workspace",
    surface: "text",
    body: normalizedBody(input.body),
  };
}

function composeGroundedSellerProductResponseImpl(input:
  | { purpose: "seller_catalogue_list" | "seller_catalogue_empty"; fact: SellerCatalogueListToolFact; body: string }
  | { purpose: "seller_product_draft"; fact: SellerProductDraftToolFact; body: string }
  | { purpose: "seller_product_stale" | "seller_product_access_denied"; tool: "list_seller_catalogue" | "get_seller_product_draft"; blocker: string; body: string }
): GroundedBuyerDiscoveryResponse {
  if (input.purpose === "seller_catalogue_list" || input.purpose === "seller_catalogue_empty") {
    assertSellerAuthorization(input.fact.authorization);
    if (input.fact.authorization.merchantId !== input.fact.merchantId || !input.fact.store.id || !input.fact.store.name.trim()) {
      throw new Error("Grounded seller catalogue requires complete owner-bound store evidence.");
    }
    const empty = input.fact.items.length === 0;
    if ((input.purpose === "seller_catalogue_empty") !== empty || input.fact.summary.totalProducts !== input.fact.items.length) {
      throw new Error("Grounded seller catalogue found inconsistent listing evidence.");
    }
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "list_seller_catalogue", kind: empty ? "authorized_seller_catalogue_empty" : "authorized_seller_catalogue", value: input.fact }],
      recovery: "none",
      nextStep: "review_seller_catalogue",
      surface: "text",
      body: normalizedBody(input.body),
    };
  }
  if (input.purpose === "seller_product_draft") {
    assertSellerAuthorization(input.fact.authorization);
    if (input.fact.authorization.merchantId !== input.fact.merchantId || !input.fact.store.id || !input.fact.store.name.trim()
      || (input.fact.listingState === "ready_for_confirmation" && (!input.fact.draft.title?.trim() || !Number.isInteger(input.fact.draft.price) || !Number.isInteger(input.fact.draft.stock)))) {
      throw new Error("Grounded seller product draft requires complete owner-bound checkpoint evidence.");
    }
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{ source: "tool", sourceId: "get_seller_product_draft", kind: "authorized_seller_product_draft", value: input.fact }],
      recovery: "none",
      nextStep: "resume_seller_product_draft",
      surface: input.fact.listingState === "ready_for_confirmation" ? "buttons" : "text",
      body: normalizedBody(input.body),
    };
  }
  if (!("tool" in input)) throw new Error("Grounded seller product response found an unsupported purpose.");
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    groundedFacts: [{ source: "tool", sourceId: input.tool, kind: "authorized_seller_product_read_blocked", value: { blocker: safeBlocker(input.blocker), factsDisclosed: false } }],
    recovery: "restart_seller_product_read",
    nextStep: "review_seller_catalogue",
    surface: "text",
    body: normalizedBody(input.body),
  };
}

function composeGroundedBuyerDiscoveryResponseImpl(input:
  | {
      purpose: "clarification";
      question: string;
      offersCategoryChoices: boolean;
    }
  | {
      purpose: "catalogue_results" | "catalogue_no_results";
      query: string;
      matches: GroundedCatalogueMatch[];
      semanticDelta?: SemanticTurnDelta;
      policyNotice?: string;
      nativeCatalogue: boolean;
      buyerCheckoutFlowAvailable?: boolean;
      deliveryQuoteBlocked?: boolean;
      /** False when a no-result reply has nothing to browse (no category is listed and no alert is offered): plain text. */
      browseAvailable?: boolean;
    }
  | {
      purpose: "selection_unavailable";
      requestedSelection: number;
      availableSelectionCount: number;
    }
  | {
      purpose: "stale_reference";
      referenceType: "catalogue_product" | "result_selection";
    }
  | {
      purpose: "tool_unavailable";
      tool: "search_products";
      blocker: string;
      query?: string;
    }
  | {
      purpose: "model_unavailable";
      planner: string;
      retryTarget?: "product_search" | "request";
    }
): GroundedBuyerDiscoveryResponse {
  if (input.purpose === "clarification") {
    const question = input.question.trim().replace(/\s+/g, " ");
    if (!question) throw new Error("Grounded clarification requires one question.");
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{
        source: "runtime",
        sourceId: "buyer_discovery",
        kind: "missing_product_query",
        value: { offersCategoryChoices: input.offersCategoryChoices },
      }],
      recovery: "ask_product",
      nextStep: "provide_product_or_browse",
      surface: input.offersCategoryChoices ? "category_list" : "text",
      body: question,
    };
  }

  if (input.purpose === "catalogue_results" || input.purpose === "catalogue_no_results") {
    const query = normalizedQuery(input.query);
    const resultCount = input.matches.length;
    if (input.purpose === "catalogue_results" && resultCount === 0) throw new Error("Catalogue results response requires grounded matches.");
    if (input.purpose === "catalogue_no_results" && resultCount !== 0) throw new Error("No-results response cannot contain matches.");
    const acknowledgment = normalizedAcknowledgment(input.policyNotice);
    const groundedFacts: GroundedResponseFact[] = [
      {
        source: "tool",
        sourceId: "search_products",
        kind: resultCount > 0 ? "catalogue_matches" : "catalogue_no_results",
        value: {
          query,
          count: resultCount,
          matches: input.matches.map((match) => ({
            productId: match.productId,
            variantId: match.variantId,
            title: match.title,
            price: match.price,
            availableForSale: match.availableForSale,
          })),
        },
      },
    ];
    if (input.semanticDelta) {
      groundedFacts.push({
        source: "policy",
        sourceId: input.semanticDelta.schemaVersion,
        kind: "accepted_semantic_delta",
        value: input.semanticDelta,
      });
    }
    if (resultCount === 0) {
      return {
        version: GROUNDED_RESPONSE_COMPOSER_VERSION,
        purpose: input.purpose,
        ...(acknowledgment ? { acknowledgment } : {}),
        groundedFacts,
        recovery: "change_search_or_browse",
        nextStep: "change_search_or_browse",
        surface: input.browseAvailable === false ? "text" : "buttons",
        body: joinAcknowledgment(acknowledgment, `I couldn’t find ‘${shortText(query, 80)}’ in stock right now.`),
      };
    }
    const deliveryBoundary = input.deliveryQuoteBlocked
      ? " I need the exact delivery address before a courier can confirm the fee or arrival time."
      : "";
    const surface = input.nativeCatalogue ? "product_list" : "option_list";
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      ...(acknowledgment ? { acknowledgment } : {}),
      groundedFacts,
      recovery: "none",
      nextStep: "compare_and_select",
      surface,
      body: joinAcknowledgment(
        acknowledgment,
        `You’re looking for ${shortText(query, 80)}. Here are the best current matches.${deliveryBoundary} Open the list to choose a current match.`,
      ),
    };
  }

  if (input.purpose === "selection_unavailable") {
    const count = Math.max(0, Math.trunc(input.availableSelectionCount));
    const selection = Math.max(1, Math.trunc(input.requestedSelection));
    const nextStep = count > 0
      ? `Choose ${count === 1 ? "option 1" : `an option from 1 to ${count}`} or send another search.`
      : "Send a fresh product search.";
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{
        source: "session",
        sourceId: "current_recommendations",
        kind: "selection_bounds",
        value: { requestedSelection: selection, availableSelectionCount: count },
      }],
      recovery: "choose_current_option_or_search",
      nextStep: "choose_option_or_new_search",
      surface: count > 0 ? "option_list" : "text",
      body: `Option ${selection} isn't in the current results. ${nextStep}`,
    };
  }

  if (input.purpose === "stale_reference") {
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{
        source: "session",
        sourceId: input.referenceType,
        kind: "reference_unavailable",
        value: { referenceType: input.referenceType },
      }],
      recovery: "refresh_search",
      nextStep: "search_again",
      surface: "text",
      body: "That product is no longer available from the current results. Search again to get fresh in-stock options.",
    };
  }

  if (input.purpose === "tool_unavailable") {
    return {
      version: GROUNDED_RESPONSE_COMPOSER_VERSION,
      purpose: input.purpose,
      groundedFacts: [{
        source: "tool",
        sourceId: input.tool,
        kind: "tool_blocker",
        value: { blocker: safeBlocker(input.blocker), query: input.query ? normalizedQuery(input.query) : undefined },
      }],
      recovery: "retry_search",
      nextStep: "retry_search",
      surface: "text",
      body: "I couldn't complete the catalogue search just now. Please try the search again.",
    };
  }

  if (input.purpose !== "model_unavailable") throw new Error(`Unsupported grounded response purpose: ${input.purpose}`);
  const retryTarget = input.retryTarget ?? "request";
  return {
    version: GROUNDED_RESPONSE_COMPOSER_VERSION,
    purpose: input.purpose,
    groundedFacts: [{
      source: "runtime",
      sourceId: input.planner,
      kind: "model_unavailable",
      value: { recoveredWithoutCommerceAction: true, retryTarget },
    }],
    recovery: retryTarget === "product_search" ? "retry_search" : "retry_request",
    nextStep: retryTarget === "product_search" ? "retry_search" : "retry_request",
    surface: "text",
    body: retryTarget === "product_search"
      ? `I couldn't interpret that reliably just now, so I made no commerce changes. Please send the product search again. ${REACH_A_PERSON}`
      : `I couldn't interpret that reliably just now, so I made no commerce changes. Please send your request again. ${REACH_A_PERSON}`,
  };
}

export const COMMERCE_GROUNDED_RESPONSE_PURPOSES = [
  "clarification", "catalogue_results", "catalogue_no_results", "selection_unavailable", "selection_required",
  "product_selected", "product_context", "product_image", "group_deal_result", "group_deal_no_results",
  "group_deal_participation_confirmation", "group_deal_participation_result", "group_deal_participation_recovery",
  "order_tracking_result", "order_tracking_reference_required", "order_tracking_selection_required", "order_tracking_access_denied",
  "order_remedy_reference_required", "order_remedy_access_denied", "order_remedy_ineligible", "order_remedy_invalid",
  "order_cancellation_confirmation", "order_cancellation_result", "refund_request_confirmation", "refund_request_result",
  "order_review_result", "order_review_ineligible", "order_review_access_denied",
  "seller_order_list", "seller_order_detail", "seller_orders_empty", "seller_order_selection_required", "seller_order_stale", "seller_order_access_denied",
  "seller_payout_summary", "seller_payouts_empty", "seller_payout_stale", "seller_payout_access_denied",
  "seller_customer_list", "seller_customer_detail", "seller_customers_empty", "seller_customer_selection_required", "seller_customer_stale", "seller_customer_access_denied",
  "seller_workspace_status", "seller_workspace_stale", "seller_workspace_access_denied",
  "seller_catalogue_list", "seller_catalogue_empty", "seller_product_draft", "seller_product_stale", "seller_product_access_denied",
  "privacy_deletion_intake_recorded", "privacy_deletion_intake_duplicate", "human_support_opened", "human_support_already_open",
  "seller_registration_completed", "seller_product_published", "seller_order_action_completed",
  "seller_customer_follow_up_queued", "seller_customer_follow_up_reconciling", "seller_customer_follow_up_failed", "seller_customer_follow_up_delivered",
  "seller_protected_handoff_ready", "goal_completed", "goal_abandoned", "goal_terminal_unavailable",
  "seller_attention_list", "seller_attention_empty", "buyer_order_history_list", "buyer_order_history_empty",
  "buyer_reorder_candidate", "buyer_reorder_selection_required", "buyer_reorder_cart_created",
  "buyer_saved_intents_list", "buyer_saved_intents_empty", "buyer_saved_intent_updated",
  "buyer_notification_consent_updated", "buyer_post_purchase_menu",
  "checkout_cancelled", "checkout_recovery", "checkout_address_required", "checkout_confirmation", "checkout_reconfirmation", "checkout_payment_pending",
  "external_supply_results", "external_checkout_route",
  "stale_reference", "tool_unavailable", "model_unavailable",
] as const satisfies readonly GroundedResponsePurpose[];

type CommerceResponsePurposeCoverage = Exclude<GroundedResponsePurpose, typeof COMMERCE_GROUNDED_RESPONSE_PURPOSES[number]>;
const COMMERCE_RESPONSE_PURPOSES_ARE_EXHAUSTIVE: CommerceResponsePurposeCoverage extends never ? true : never = true;
void COMMERCE_RESPONSE_PURPOSES_ARE_EXHAUSTIVE;

export type CommerceGroundedResponseRequest =
  | { renderer: "workflow"; input: Parameters<typeof composeGroundedWorkflowResponseImpl>[0] }
  | { renderer: "privacy"; input: Parameters<typeof composeGroundedPrivacyDeletionResponseImpl>[0] }
  | { renderer: "support"; input: Parameters<typeof composeGroundedHumanSupportResponseImpl>[0] }
  | { renderer: "seller_action"; input: Parameters<typeof composeGroundedSellerActionResponseImpl>[0] }
  | { renderer: "order_tracking"; input: Parameters<typeof composeGroundedOrderTrackingResponseImpl>[0] }
  | { renderer: "seller_order"; input: Parameters<typeof composeGroundedSellerOrderResponseImpl>[0] }
  | { renderer: "seller_customer"; input: Parameters<typeof composeGroundedSellerCustomerResponseImpl>[0] }
  | { renderer: "seller_payout"; input: Parameters<typeof composeGroundedSellerPayoutResponseImpl>[0] }
  | { renderer: "seller_workspace"; input: Parameters<typeof composeGroundedSellerWorkspaceStatusResponseImpl>[0] }
  | { renderer: "seller_product"; input: Parameters<typeof composeGroundedSellerProductResponseImpl>[0] }
  | { renderer: "buyer_discovery"; input: Parameters<typeof composeGroundedBuyerDiscoveryResponseImpl>[0] };

type CommerceResponseRequests = { grounded: CommerceGroundedResponseRequest };

export const COMMERCE_GROUNDED_RESPONSE_REGISTRATION = defineDomainResponseRegistration<
  "commerce",
  GroundedResponsePurpose,
  CommerceResponseRequests,
  GroundedResponseFact,
  GroundedBuyerDiscoveryResponse
>({
  schemaVersion: "neo-domain-response-registration-v1",
  domain: "commerce",
  responseVersion: GROUNDED_RESPONSE_COMPOSER_VERSION,
  renderers: {
    grounded: {
      purposes: COMMERCE_GROUNDED_RESPONSE_PURPOSES,
      render: renderCommerceGroundedResponse,
    },
  },
});

export function composeCommerceGroundedResponse(request: CommerceGroundedResponseRequest) {
  return composeDomainResponse(COMMERCE_GROUNDED_RESPONSE_REGISTRATION, "commerce", "grounded", request);
}

export function composeGroundedWorkflowResponse(input: GroundedWorkflowResponseInput): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "workflow", input }).response;
}

export function composeGroundedPrivacyDeletionResponse(input: Parameters<typeof composeGroundedPrivacyDeletionResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "privacy", input }).response;
}

export function composeGroundedHumanSupportResponse(input: Parameters<typeof composeGroundedHumanSupportResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "support", input }).response;
}

export function composeGroundedSellerActionResponse(input: Parameters<typeof composeGroundedSellerActionResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "seller_action", input }).response;
}

export function composeGroundedOrderTrackingResponse(input: Parameters<typeof composeGroundedOrderTrackingResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "order_tracking", input }).response;
}

export function composeGroundedSellerOrderResponse(input: Parameters<typeof composeGroundedSellerOrderResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "seller_order", input }).response;
}

export function composeGroundedSellerCustomerResponse(input: Parameters<typeof composeGroundedSellerCustomerResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "seller_customer", input }).response;
}

export function composeGroundedSellerPayoutResponse(input: Parameters<typeof composeGroundedSellerPayoutResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "seller_payout", input }).response;
}

export function composeGroundedSellerWorkspaceStatusResponse(input: Parameters<typeof composeGroundedSellerWorkspaceStatusResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "seller_workspace", input }).response;
}

export function composeGroundedSellerProductResponse(input: Parameters<typeof composeGroundedSellerProductResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "seller_product", input }).response;
}

export function composeGroundedBuyerDiscoveryResponse(input: Parameters<typeof composeGroundedBuyerDiscoveryResponseImpl>[0]): GroundedBuyerDiscoveryResponse {
  return composeCommerceGroundedResponse({ renderer: "buyer_discovery", input }).response;
}

function renderCommerceGroundedResponse(request: CommerceGroundedResponseRequest): GroundedBuyerDiscoveryResponse {
  switch (request.renderer) {
    case "workflow": return composeGroundedWorkflowResponseImpl(request.input);
    case "privacy": return composeGroundedPrivacyDeletionResponseImpl(request.input);
    case "support": return composeGroundedHumanSupportResponseImpl(request.input);
    case "seller_action": return composeGroundedSellerActionResponseImpl(request.input);
    case "order_tracking": return composeGroundedOrderTrackingResponseImpl(request.input);
    case "seller_order": return composeGroundedSellerOrderResponseImpl(request.input);
    case "seller_customer": return composeGroundedSellerCustomerResponseImpl(request.input);
    case "seller_payout": return composeGroundedSellerPayoutResponseImpl(request.input);
    case "seller_workspace": return composeGroundedSellerWorkspaceStatusResponseImpl(request.input);
    case "seller_product": return composeGroundedSellerProductResponseImpl(request.input);
    case "buyer_discovery": return composeGroundedBuyerDiscoveryResponseImpl(request.input);
  }
}

function normalizedQuery(value: string): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized) throw new Error("Grounded catalogue response requires a query.");
  return normalized;
}

function normalizedAcknowledgment(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/\s+/g, " ");
  return normalized || undefined;
}

function normalizedBody(value: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error("Grounded workflow response requires a body.");
  return normalized;
}

function joinAcknowledgment(acknowledgment: string | undefined, body: string): string {
  return acknowledgment ? `${acknowledgment} ${body}` : body;
}

function safeBlocker(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9:_-]+/g, "_").slice(0, 120);
  return normalized || "tool_unavailable";
}

function shortText(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}
