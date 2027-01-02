import { randomUUID } from "node:crypto";

import { formatNigerianPriceConstraint, stripNigerianPriceConstraint } from "../commerce/commerce-language";
import {
  COMMERCE_CONVERSATION_DOMAIN_ADAPTER_VERSION,
  COMMERCE_CONVERSATION_TOOL_REGISTRATION,
} from "../commerce/commerce-conversation-tools";
import { validFocus, type ConversationFocus } from "./conversation-focus";
import type { AppDatabase } from "./db";
import { WITHHELD_IDENTITY_MESSAGE, WITHHELD_MESSAGE } from "./secret-redaction";
import type { GroundedBuyerDiscoveryResponse } from "./conversation-response";
import {
  applyDomainPlannerDecision,
  createDomainSessionState,
  defineDomainConversationContract,
  synchronizeDomainSessionState,
  validateDomainToolExecution,
} from "./platform/domain-conversation";

export const COMMERCE_SESSION_STATE_SCHEMA_VERSION = "neo-commerce-session-state-v1" as const;

export const CONVERSATION_INTENT_TYPES = [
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
  "track_order",
  "read_seller_orders",
  "read_seller_payouts",
  "read_seller_customers",
  "read_seller_workspace_status",
  "read_seller_products",
  "seller_attention_reads",
  "buyer_order_history_reads",
  "buyer_reorder_action",
  "buyer_saved_intent_management",
  "seller_registration_action",
  "seller_product_publication_action",
  "seller_order_fulfilment_action",
  "seller_customer_follow_up_action",
  "seller_protected_handoff_action",
  "cancel_order",
  "request_refund",
  "create_review",
  "seller_action",
  "privacy_request",
  "human_support_request",
  "general_conversation",
  "unknown",
] as const;

export type ConversationIntentType = (typeof CONVERSATION_INTENT_TYPES)[number];

export const CONVERSATION_TOOL_NAMES = [
  "search_products",
  "search_active_group_deals",
  "join_group_deal",
  "get_product_details",
  "check_inventory",
  "get_delivery_options",
  "get_seller_reputation",
  "get_buyer_saved_cart",
  "get_buyer_pending_checkout",
  "update_buyer_cart",
  "accept_checkout_quote",
  "create_order",
  "get_order_status",
  "get_seller_attention_summary",
  "list_buyer_orders",
  "get_reorder_candidate",
  "create_reorder_cart",
  "list_buyer_saved_intents",
  "save_buyer_intent",
  "remove_buyer_saved_intent",
  "set_buyer_notification_consent",
  "list_seller_orders",
  "get_seller_order",
  "get_seller_payout_summary",
  "list_seller_customers",
  "get_seller_customer",
  "get_seller_workspace_status",
  "list_seller_catalogue",
  "get_seller_product_draft",
  "create_seller_workspace",
  "publish_seller_product",
  "seller_order_confirm_stock",
  "seller_order_mark_preparing",
  "seller_order_mark_ready",
  "seller_order_request_dispatch",
  "seller_order_confirm_dispatch",
  "seller_order_complete_order",
  "queue_seller_customer_follow_up",
  "open_seller_protected_handoff",
  "initiate_payment",
  "cancel_order",
  "request_refund",
  "create_review",
  "open_return_case",
  "record_privacy_request",
  "request_human_support",
] as const;

export type ConversationToolName = (typeof CONVERSATION_TOOL_NAMES)[number];

export const CONVERSATION_STATE_PATHS = [
  "buyer.productQuery",
  "buyer.colour",
  "buyer.size",
  "buyer.quantity",
  "buyer.location",
  "buyer.deliveryTiming",
  "buyer.minimumPriceNaira",
  "buyer.maximumPriceNaira",
  "unresolvedQuestions",
] as const;

export type ConversationStatePath = (typeof CONVERSATION_STATE_PATHS)[number];
export type ConversationStateOperation = "set" | "add" | "remove" | "clear";

export type ConversationIntentDecision = {
  type: ConversationIntentType;
  confidence: number;
};

export type ConversationEntities = {
  productQuery?: string;
  productId?: string;
  colour?: string;
  size?: string;
  quantity?: number;
  location?: string;
  deliveryTiming?: string;
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
  orderReference?: string;
  /** What else someone wants in a home, apart from its area, size and rent. */
  otherWishes?: string;
  /** Whether they want the home they ask about to be saved, when they say so. */
  saveHome?: "yes" | "no";
  requestedVariants?: Array<{
    size?: string;
    colour?: string;
    quantity: number;
  }>;
};

export type ConversationStateChange = {
  operation: ConversationStateOperation;
  path: ConversationStatePath;
  value?: string;
};

export type ConversationCartItem = {
  productId: string;
  variantId?: string;
  quantity: number;
  unitPrice?: number;
};

export type CommerceSessionState = {
  focus?: ConversationFocus;
  buyer: {
    productQuery?: string;
    colour?: string;
    size?: string;
    quantity?: number;
    location?: string;
    deliveryTiming?: string;
    minimumPriceNaira?: number;
    maximumPriceNaira?: number;
    activeProductIds: string[];
    selectedVariantId?: string;
    cartId?: string;
    cartVersion?: number;
    cart: ConversationCartItem[];
    requestedVariants: Array<{ size?: string; colour?: string; quantity: number }>;
  };
  activeGoals: Array<{
    type: ConversationIntentType;
    status: "pending" | "suspended" | "completed";
    checkpoint?: string;
  }>;
  unresolvedQuestions: string[];
  lastConfirmedAction?: string;
  updatedAt: string;
};

export type CommerceSessionStateUpdate = {
  recommendations?: Array<{ productId: string }>;
  selected?: { variantId: string };
  cartItem?: ConversationCartItem;
  cartItems?: ConversationCartItem[];
  cartId?: string;
  cartVersion?: number;
  activeGoals?: CommerceSessionState["activeGoals"];
  confirmedAction?: string;
  resolvedQuestions?: string[];
  now: string;
};

export type ConversationDecisionTrace = {
  id: string;
  providerResponseId?: string;
  intents: ConversationIntentDecision[];
  entities: ConversationEntities;
  proposedStateChanges: ConversationStateChange[];
  requiredTools: ConversationToolName[];
  missingInformation: string[];
  requiresConfirmation: boolean;
  confirmationProvided: boolean;
  responsePlan: string;
  semanticDelta?: import("./conversation-policy").SemanticTurnDelta;
  dialoguePolicyVersion?: string;
  dialoguePolicyApplied?: boolean;
  dialoguePolicyRejections?: string[];
};

export type ConversationFailureCategory =
  | "intent_error"
  | "state_loss"
  | "tool_error"
  | "model_error"
  | "hallucination"
  | "repetition"
  | "unsafe_action"
  | "checkout_abandonment"
  | "human_escalation"
  | "low_confidence"
  | "user_correction"
  | "conversation_loop";

export type ConversationQualityReview = {
  id: string;
  decisionId: string;
  reviewerProvider: string;
  reviewerModel: string;
  understoodUser: boolean;
  preservedState: boolean;
  usedCorrectTools: boolean;
  unsupportedClaims: boolean;
  advancedTransaction: boolean;
  requestedUnnecessaryInformation: boolean;
  confirmationHandled: boolean;
  firstFailurePoint?: string;
  firstFailureLayer?: ConversationFailureLayer;
  rubricVersion?: string;
  failureLabels: string[];
  suggestedTestCase?: unknown;
  proposedPromptChange?: string;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
};

export type ConversationFailureLayer =
  | "context"
  | "interpretation"
  | "policy"
  | "tool_plan"
  | "tool"
  | "composition"
  | "delivery"
  | "user_abandonment";

export type ConversationReviewCase = {
  decisionId: string;
  message: string;
  primaryIntent: string;
  confidence: number;
  decision: {
    intents: ConversationIntentDecision[];
    entities: ConversationEntities;
    proposedStateChanges: ConversationStateChange[];
    requiredTools: ConversationToolName[];
    missingInformation: string[];
    requiresConfirmation: boolean;
    confirmationProvided: boolean;
    responsePlan: string;
  };
  previousState: CommerceSessionState;
  nextState: CommerceSessionState;
  toolResults: unknown;
  failureLabels: ConversationFailureCategory[];
  createdAt: string;
};

export const COMMERCE_PLANNER_SCHEMA_VERSION = "neo-whatsapp-conversation-plan-v8" as const;

export const COMMERCE_CONVERSATION_STATE_CONTRACT = defineDomainConversationContract<
  "commerce",
  CommerceSessionState,
  ConversationDecisionTrace,
  CommerceSessionStateUpdate
>({
  schemaVersion: "neo-domain-conversation-contract-v1",
  domain: "commerce",
  adapterVersion: COMMERCE_CONVERSATION_DOMAIN_ADAPTER_VERSION,
  plannerContractVersion: COMMERCE_PLANNER_SCHEMA_VERSION,
  stateSchemaVersion: COMMERCE_SESSION_STATE_SCHEMA_VERSION,
  createState: createCommerceSessionState,
  reduceDecision: reduceCommerceConversationDecision,
  synchronizeState: synchronizeCommerceState,
});

export function emptyCommerceSessionState(now: string): CommerceSessionState {
  return createDomainSessionState(COMMERCE_CONVERSATION_STATE_CONTRACT, now);
}

function createCommerceSessionState(now: string): CommerceSessionState {
  return {
    buyer: { activeProductIds: [], cart: [], requestedVariants: [] },
    activeGoals: [],
    unresolvedQuestions: [],
    updatedAt: now,
  };
}

export function applyConversationDecision(
  current: CommerceSessionState | undefined,
  trace: ConversationDecisionTrace,
  now: string,
): CommerceSessionState {
  return applyDomainPlannerDecision(COMMERCE_CONVERSATION_STATE_CONTRACT, current, trace, now);
}

function reduceCommerceConversationDecision(
  current: CommerceSessionState | undefined,
  trace: ConversationDecisionTrace,
  now: string,
): CommerceSessionState {
  const next = structuredClone(current ?? createCommerceSessionState(now));
  if (!validFocus(next.focus, now)) delete next.focus;
  next.buyer.activeProductIds ??= [];
  next.buyer.cart ??= [];
  next.buyer.requestedVariants ??= [];

  if (trace.intents.length > 0 && trace.intents.every((intent) => intent.type === "general_conversation" || intent.type === "unknown")) {
    return next;
  }

  for (const change of trace.proposedStateChanges) applyValidatedStateChange(next, change);

  if (trace.entities.minimumPriceNaira !== undefined || trace.entities.maximumPriceNaira !== undefined) {
    delete next.buyer.minimumPriceNaira;
    delete next.buyer.maximumPriceNaira;
  }

  const entityChanges: ConversationStateChange[] = [
    entityChange("buyer.productQuery", trace.entities.productQuery),
    entityChange("buyer.colour", trace.entities.colour),
    entityChange("buyer.size", trace.entities.size),
    entityChange("buyer.quantity", trace.entities.quantity),
    entityChange("buyer.location", trace.entities.location),
    entityChange("buyer.deliveryTiming", trace.entities.deliveryTiming),
    entityChange("buyer.minimumPriceNaira", trace.entities.minimumPriceNaira),
    entityChange("buyer.maximumPriceNaira", trace.entities.maximumPriceNaira),
  ].filter((change): change is ConversationStateChange => Boolean(change));
  for (const change of entityChanges) applyValidatedStateChange(next, change);
  if (trace.entities.requestedVariants?.length) {
    next.buyer.requestedVariants = trace.entities.requestedVariants
      .filter((variant) => variant.quantity >= 1 && variant.quantity <= 100 && Boolean(variant.size || variant.colour))
      .slice(0, 10);
    if (next.buyer.requestedVariants.length > 1) {
      next.unresolvedQuestions = unique([
        ...next.unresolvedQuestions,
        "Confirm each requested variant before creating separate single-product orders.",
      ]);
    }
  }

  const interpretedGoals = unique(trace.intents.map((intent) => intent.type)).map((type) => ({
    type,
    status: completedByInterpretation(type) ? "completed" as const : "pending" as const,
  }));
  next.activeGoals = mergeGoals(next.activeGoals, interpretedGoals);
  next.unresolvedQuestions = unique([
    ...next.unresolvedQuestions,
    ...trace.missingInformation.map((item) => item.trim()).filter(Boolean),
  ]).slice(0, 12);
  next.updatedAt = now;
  return next;
}

export function syncCommerceSessionState(
  state: CommerceSessionState,
  input: CommerceSessionStateUpdate,
): CommerceSessionState {
  return synchronizeDomainSessionState(COMMERCE_CONVERSATION_STATE_CONTRACT, state, input);
}

function synchronizeCommerceState(
  state: CommerceSessionState,
  input: CommerceSessionStateUpdate,
): CommerceSessionState {
  const next = structuredClone(state);
  if (!validFocus(next.focus, input.now)) delete next.focus;
  if (input.recommendations) next.buyer.activeProductIds = unique(input.recommendations.map((item) => item.productId));
  if (input.selected) next.buyer.selectedVariantId = input.selected.variantId;
  if (input.cartItems) {
    next.buyer.cart = input.cartItems;
    if (input.cartItems.length === 1) next.buyer.quantity = input.cartItems[0]!.quantity;
  } else if (input.cartItem) {
    next.buyer.cart = [input.cartItem];
    next.buyer.quantity = input.cartItem.quantity;
  }
  if (input.cartId) next.buyer.cartId = input.cartId;
  if (input.cartVersion !== undefined) next.buyer.cartVersion = input.cartVersion;
  if (input.activeGoals) next.activeGoals = input.activeGoals;
  if (input.confirmedAction) next.lastConfirmedAction = input.confirmedAction;
  if (input.resolvedQuestions?.length) {
    const resolved = new Set(input.resolvedQuestions.map(normalizeText));
    next.unresolvedQuestions = next.unresolvedQuestions.filter((item) => !resolved.has(normalizeText(item)));
  }
  next.updatedAt = input.now;
  return next;
}

export function buyerSearchQuery(body: string | undefined, state: CommerceSessionState): string | undefined {
  const correction = correctedBuyerProduct(body);
  const bodyProduct = stripNigerianPriceConstraint(body ?? "").trim();
  const explicitProduct = correction ?? state.buyer.productQuery?.trim() ?? (bodyProduct || undefined);
  const priceConstraint = formatNigerianPriceConstraint(state.buyer);
  const parts = [
    explicitProduct,
    state.buyer.colour,
    state.buyer.size ? `size ${state.buyer.size}` : undefined,
    priceConstraint,
    state.buyer.location ? `in ${state.buyer.location}` : undefined,
    // Every search word must match a product. These two only rank results, so "yesterday" or "by Friday" stays out.
    state.buyer.deliveryTiming?.match(/\b(?:today|tomorrow)\b/i)?.[0],
  ].filter((value): value is string => Boolean(value?.trim()));

  if (parts.length > 0) return unique(parts.map((part) => part.trim())).join(" ");
  return body?.trim() || undefined;
}

const nowShowing = String.raw`(?:but|and)\s+you(?:'re|\s+are)\s+showing\b`;
const productEnd = String.raw`(?:[,.;]|(?<!\s)\s+${nowShowing})`;
/** The product ends here, but only blanks were written for it. */
const noProduct = String.raw`(?:(?<=\s[^\S\n\r\u2028\u2029])[,.;]|(?<=\s[^\S\n\r\u2028\u2029]\s+)${nowShowing})`;
const askedForProduct = new RegExp(
  String.raw`asked\s+for\s+(?!\s)(?:an?\s+(?!\s)(?:(.+?)${productEnd}|${noProduct})|(.+?)${productEnd}|${noProduct})`, "iy");

function correctedBuyerProduct(body: string | undefined): string | undefined {
  if (!body) return undefined;
  let searchedTo = 0;
  for (const { 0: lead, index } of body.matchAll(/\basked\s+for\s+(?:an?\s+)?/gi)) {
    const start = index + lead.length;
    // When one "asked for" finds no ending on its line, a later one on that line finds none either.
    if (start < searchedTo) continue;
    askedForProduct.lastIndex = index;
    const product = askedForProduct.exec(body);
    if (product) return (product[1] ?? product[2])?.trim() || undefined;
    const lineEnd = body.slice(start).search(/[\n\r\u2028\u2029]/);
    searchedTo = lineEnd < 0 ? body.length : start + lineEnd;
  }
  return undefined;
}

export function validateRequiredTools(
  required: ConversationToolName[],
  executed: ConversationToolName[],
): { required: ConversationToolName[]; executed: ConversationToolName[]; missing: ConversationToolName[] } {
  return validateDomainToolExecution(COMMERCE_CONVERSATION_TOOL_REGISTRATION, required, executed);
}

export function detectConversationFailures(input: {
  body?: string;
  confidence: number;
  previousInboundBody?: string;
  previousState?: CommerceSessionState;
  nextState: CommerceSessionState;
  requiresConfirmation: boolean;
  confirmationProvided: boolean;
  confirmedAction?: string;
  missingTools: ConversationToolName[];
}): ConversationFailureCategory[] {
  const failures: ConversationFailureCategory[] = [];
  const body = normalizeText(input.body ?? "");
  if (input.confidence < 0.55) failures.push("low_confidence");
  if (body && body === normalizeText(input.previousInboundBody ?? "")) failures.push("repetition");
  if (/\b(?:that(?:'s| is) not what i meant|you misunderstood|wrong one|not that)\b/i.test(input.body ?? "")) failures.push("user_correction");
  if (/\b(?:human|person|support agent|customer care|speak to someone)\b/i.test(input.body ?? "")) failures.push("human_escalation");
  if (input.missingTools.length > 0) failures.push("tool_error");
  if (input.requiresConfirmation && !input.confirmationProvided && input.confirmedAction) failures.push("unsafe_action");
  if (lostEstablishedBuyerState(input.previousState, input.nextState)) failures.push("state_loss");
  return unique(failures);
}

export async function insertConversationDecision(
  db: AppDatabase,
  input: {
    trace: ConversationDecisionTrace;
    chatSessionId: string;
    messageEventId: string;
    planner: string;
    primaryIntent: string;
    confidence: number;
    previousState: CommerceSessionState;
    nextState: CommerceSessionState;
    toolResults: unknown;
    responseComposition?: GroundedBuyerDiscoveryResponse;
    failures: ConversationFailureCategory[];
    now: string;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO conversation_decisions (
      id, chat_session_id, message_event_id, planner, provider_response_id, primary_intent,
      confidence, intents_json, entities_json, proposed_state_changes_json, required_tools_json,
      missing_information_json, requires_confirmation, response_plan, previous_state_json,
      confirmation_provided, next_state_json, tool_results_json, failure_flags_json, created_at,
      semantic_delta_json, dialogue_policy_version, dialogue_policy_applied, dialogue_policy_rejections_json,
      response_composer_version, response_composition_json
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20,
      $21, $22, $23, $24, $25, $26)`,
    [input.trace.id,
    input.chatSessionId,
    input.messageEventId,
    input.planner,
    input.trace.providerResponseId ?? null,
    input.primaryIntent,
    input.confidence,
    JSON.stringify(input.trace.intents),
    JSON.stringify(input.trace.entities),
    JSON.stringify(input.trace.proposedStateChanges),
    JSON.stringify(input.trace.requiredTools),
    JSON.stringify(input.trace.missingInformation),
    input.trace.requiresConfirmation ? 1 : 0,
    input.trace.responsePlan,
    JSON.stringify(input.previousState),
    input.trace.confirmationProvided ? 1 : 0,
    JSON.stringify(input.nextState),
    JSON.stringify(input.toolResults),
    JSON.stringify(input.failures),
    input.now,
    input.trace.semanticDelta ? JSON.stringify(input.trace.semanticDelta) : null,
    input.trace.dialoguePolicyVersion ?? null,
    input.trace.dialoguePolicyApplied ? 1 : 0,
    JSON.stringify(input.trace.dialoguePolicyRejections ?? []),
    input.responseComposition?.version ?? null,
    input.responseComposition ? JSON.stringify(input.responseComposition) : null],
  );

  for (const category of input.failures) {
    await db.execute(
      `INSERT INTO conversation_failures (id, decision_id, category, status, details_json, created_at)
       VALUES ($1, $2, $3, 'pending_review', $4, $5)`,
      [randomUUID(), input.trace.id, category, JSON.stringify({ messageEventId: input.messageEventId }), input.now],
    );
  }
}

export async function recordConversationQualityReview(db: AppDatabase, review: ConversationQualityReview): Promise<void> {
  await db.execute(
    `INSERT INTO conversation_quality_reviews (
      id, decision_id, reviewer_provider, reviewer_model, understood_user, preserved_state,
      used_correct_tools, unsupported_claims, advanced_transaction, requested_unnecessary_information,
      confirmation_handled, first_failure_point, failure_labels_json, suggested_test_case_json,
      proposed_prompt_change, status, created_at, rubric_version, first_failure_layer
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [review.id,
    review.decisionId,
    review.reviewerProvider,
    review.reviewerModel,
    review.understoodUser ? 1 : 0,
    review.preservedState ? 1 : 0,
    review.usedCorrectTools ? 1 : 0,
    review.unsupportedClaims ? 1 : 0,
    review.advancedTransaction ? 1 : 0,
    review.requestedUnnecessaryInformation ? 1 : 0,
    review.confirmationHandled ? 1 : 0,
    review.firstFailurePoint ?? null,
    JSON.stringify(review.failureLabels),
    review.suggestedTestCase === undefined ? null : JSON.stringify(review.suggestedTestCase),
    review.proposedPromptChange ?? null,
    review.status,
    review.createdAt,
    review.rubricVersion ?? null,
    review.firstFailureLayer ?? null],
  );
}

export async function recordConversationProcessingFailure(
  db: AppDatabase,
  input: {
    provider: string;
    providerEventId: string;
    planner: string;
    decision: ConversationDecisionTrace;
    stateSnapshot: unknown;
    error: unknown;
    now: string;
  },
): Promise<void> {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  await db.execute(
    `INSERT INTO conversation_processing_failures (
       id, provider, provider_event_id, planner, category, error_message,
       decision_json, state_snapshot_json, created_at
     ) VALUES ($1, $2, $3, $4, 'tool_error', $5, $6, $7, $8)
     ON CONFLICT(provider, provider_event_id) DO UPDATE SET
       error_message = excluded.error_message,
       decision_json = excluded.decision_json,
       state_snapshot_json = excluded.state_snapshot_json,
       created_at = excluded.created_at`,
    [randomUUID(),
    input.provider,
    input.providerEventId,
    input.planner,
    redactReviewText(message).slice(0, 1_000),
    JSON.stringify(input.decision),
    JSON.stringify(input.stateSnapshot ?? {}),
    input.now],
  );
}

export async function pendingConversationReviewCases(db: AppDatabase, limit = 100): Promise<ConversationReviewCase[]> {
  return conversationReviewCases(db, limit, true);
}

export async function unreviewedConversationReviewCases(db: AppDatabase, limit = 500): Promise<ConversationReviewCase[]> {
  return conversationReviewCases(db, limit, false);
}

async function conversationReviewCases(db: AppDatabase, limit: number, failuresOnly: boolean): Promise<ConversationReviewCase[]> {
  const rows = await db.query<{
    id: string;
    primary_intent: string;
    confidence: number;
    intents_json: string;
    entities_json: string;
    proposed_state_changes_json: string;
    required_tools_json: string;
    missing_information_json: string;
    requires_confirmation: number;
    confirmation_provided: number;
    response_plan: string;
    previous_state_json: string;
    next_state_json: string;
    tool_results_json: string;
    failure_flags_json: string;
    created_at: string;
    body: string | null;
  }>(
    `SELECT
       decisions.id, decisions.primary_intent, decisions.confidence, decisions.intents_json,
       decisions.entities_json, decisions.proposed_state_changes_json, decisions.required_tools_json,
       decisions.missing_information_json, decisions.requires_confirmation, decisions.confirmation_provided, decisions.response_plan,
       decisions.previous_state_json, decisions.next_state_json, decisions.tool_results_json,
       decisions.failure_flags_json, decisions.created_at, messages.body
     FROM conversation_decisions AS decisions
     JOIN message_events AS messages ON messages.id = decisions.message_event_id
     LEFT JOIN conversation_quality_reviews AS reviews ON reviews.decision_id = decisions.id
     WHERE reviews.id IS NULL
       AND COALESCE(messages.body, '') NOT IN ($2, $3)
       ${failuresOnly ? "AND decisions.failure_flags_json <> '[]'" : ""}
     ORDER BY decisions.created_at ASC
     LIMIT $1`,
    // These cases are graded by a model, so a withheld message is never one of them.
    [Math.max(1, Math.min(500, Math.trunc(limit))), WITHHELD_MESSAGE, WITHHELD_IDENTITY_MESSAGE],
  );

  return rows.map((row) => ({
    decisionId: row.id,
    message: redactReviewText(row.body ?? ""),
    primaryIntent: row.primary_intent,
    confidence: row.confidence,
    decision: {
      intents: JSON.parse(row.intents_json) as ConversationIntentDecision[],
      entities: JSON.parse(row.entities_json) as ConversationEntities,
      proposedStateChanges: JSON.parse(row.proposed_state_changes_json) as ConversationStateChange[],
      requiredTools: JSON.parse(row.required_tools_json) as ConversationToolName[],
      missingInformation: JSON.parse(row.missing_information_json) as string[],
      requiresConfirmation: row.requires_confirmation === 1,
      confirmationProvided: row.confirmation_provided === 1,
      responsePlan: row.response_plan,
    },
    previousState: JSON.parse(row.previous_state_json) as CommerceSessionState,
    nextState: JSON.parse(row.next_state_json) as CommerceSessionState,
    toolResults: JSON.parse(row.tool_results_json) as unknown,
    failureLabels: JSON.parse(row.failure_flags_json) as ConversationFailureCategory[],
    createdAt: row.created_at,
  }));
}

export async function conversationFailureClusters(db: AppDatabase): Promise<Array<{ category: ConversationFailureCategory; count: number }>> {
  return db.query<{ category: ConversationFailureCategory; count: number }>(
    `SELECT category, COUNT(*) AS count
     FROM conversation_failures
     WHERE status = 'pending_review'
     GROUP BY category
     ORDER BY count DESC, category ASC`,
  );
}

function applyValidatedStateChange(state: CommerceSessionState, change: ConversationStateChange): void {
  if (!CONVERSATION_STATE_PATHS.includes(change.path)) return;
  const value = change.value?.trim();

  if (change.path === "unresolvedQuestions") {
    if (change.operation === "clear") state.unresolvedQuestions = [];
    else if (change.operation === "add" && value) state.unresolvedQuestions = unique([...state.unresolvedQuestions, value]).slice(0, 12);
    else if (change.operation === "remove" && value) state.unresolvedQuestions = state.unresolvedQuestions.filter((item) => normalizeText(item) !== normalizeText(value));
    else if (change.operation === "set") state.unresolvedQuestions = value ? [value] : [];
    return;
  }

  const key = change.path.slice("buyer.".length) as keyof Pick<CommerceSessionState["buyer"], "productQuery" | "colour" | "size" | "quantity" | "location" | "deliveryTiming" | "minimumPriceNaira" | "maximumPriceNaira">;
  if (change.operation === "clear" || !value) {
    delete state.buyer[key];
    return;
  }
  if (change.operation !== "set") return;
  if (key === "quantity" || key === "minimumPriceNaira" || key === "maximumPriceNaira") {
    const numericValue = Number.parseInt(value, 10);
    const maximum = key === "quantity" ? 100 : 10_000_000_000;
    if (!Number.isSafeInteger(numericValue) || numericValue < 1 || numericValue > maximum) return;
    state.buyer[key] = numericValue;
    return;
  }
  (state.buyer as Record<string, unknown>)[key] = value.slice(0, 160);
}

function entityChange(path: ConversationStatePath, value: string | number | undefined): ConversationStateChange | undefined {
  if (value === undefined || value === "" || value === 0) return undefined;
  return { operation: "set", path, value: String(value) };
}

function completedByInterpretation(type: ConversationIntentType): boolean {
  return type === "general_conversation" || type === "unknown";
}

function mergeGoals(
  current: CommerceSessionState["activeGoals"],
  incoming: CommerceSessionState["activeGoals"],
): CommerceSessionState["activeGoals"] {
  const goals = new Map(current.map((goal) => [goal.type, goal]));
  for (const goal of incoming) goals.set(goal.type, goal);
  return [...goals.values()];
}

function lostEstablishedBuyerState(previous: CommerceSessionState | undefined, next: CommerceSessionState): boolean {
  if (!previous) return false;
  for (const key of ["productQuery", "colour", "size", "quantity", "location", "minimumPriceNaira", "maximumPriceNaira"] as const) {
    if (previous.buyer[key] !== undefined && next.buyer[key] === undefined) return true;
  }
  return previous.buyer.cart.length > 0 && next.buyer.cart.length === 0;
}

function normalizeText(value: string): string {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim();
}

function redactReviewText(value: string): string {
  return value
    .replace(/\b[A-Z0-9._%+-]+(@[A-Z0-9.-]+\.[A-Z]{2,}\b)?/gi, (run, domain?: string) => domain ? "[EMAIL]" : run)
    .replace(/(?:\+?234|0)[789][01]\d{8}\b/g, "[PHONE]")
    .replace(/\b(?:nin|bvn)\s*(?:[:#-]\s*)?\d{11}\b/gi, "[IDENTITY REDACTED]")
    .slice(0, 2_000);
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
