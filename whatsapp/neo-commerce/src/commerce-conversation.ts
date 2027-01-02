import { isWithheldMessage, WITHHELD_IDENTITY_MESSAGE, WITHHELD_MESSAGE } from "../../../platform/neo-api/src/shared/secret-redaction";
import { jobMatchesReply, jobRequest, latestJobReportReply } from "./job-report-presentation";
import { createOpenAiAssistant, type AssistantTool, type AssistantTurnInput, type AssistantTurnResult, type AssistantTurnRunner }from "../../../platform/neo-api/src/shared/assistant-turn";
import { assertStagingCommerceWrite, stagingCommerceWriteRefusal } from "../../../platform/neo-api/src/commerce/staging-writes";
import { neoBrand } from "../../../platform/neo-api/src/shared/brand";
import { confirmedChoices, type FeatureChoice } from "../../../platform/neo-api/src/shared/confirmed-features";
import { createHash, randomUUID } from "node:crypto";
import { buyerFacingStoreName } from "../../../platform/neo-api/src/commerce/buyer-facing-store";
import { createSortableId, type DisputeType } from "../../../platform/neo-api/src/shared/domain";
import { parseNigerianPriceConstraint, stripNigerianPriceConstraint } from "../../../platform/neo-api/src/commerce/commerce-language";
import { catalogueOverview, catalogueSummaryForStore, getProduct, getProductVariant, lockVariantStock, publishedCatalogueVariant, searchPublishedProducts, type CatalogueOverview, type CatalogueSearchResult, type ProductRecord, type ProductVariantRecord } from "../../../platform/neo-api/src/commerce/catalog";
import { createExternalCheckoutRoute, rankCommerceSupplyOffers, recordCommerceSupplySearch, selectExternalSupplyOffer, type CommerceSupplyOrchestrator, type PersistedCommerceSupplyOffer } from "../../../platform/neo-api/src/commerce/commerce-supply";
import { reviewedItemChanges, reviewedItemDetails, reviewedShop } from "../../../platform/neo-api/src/commerce/checkout-review";
import { checkoutReviewBody, checkoutReviewChanges, pendingOrderItems } from "./checkout-review-message";
import { WHATSAPP_PRESENTATION_LIMITS } from "../../../platform/neo-api/src/shared/presentation/limits";
import { addUserRole, addressForUser, createAddress, createUser, getMerchant, findUserByPhoneNumber, getUser, getStore, merchantForOwner, storeForMerchant, type MerchantRecord, type StoreRecord, type UserRecord } from "../../../platform/neo-api/src/commerce/commerce";
import { createReorderCart, listBuyerOrders, requestOrderSupportSubject, type BuyerOrderSummary, type ReorderCandidate, type SupportCaseSubjectType } from "../../../platform/neo-api/src/commerce/buyer-retention";
import { sellerCustomerForMerchant, sellerCustomersForMerchant, sellerFollowUpBody, sellerFollowUpPermission, type SellerCustomerRecord, type SellerFollowUpTemplate } from "../../../platform/neo-api/src/commerce/customers";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { getOutboxCommand, type DeliveryMode } from "../../../platform/neo-api/src/shared/durable-queue";
import type { WhatsAppSendCommandPayload } from "../../../platform/neo-api/src/shared/provider-runtime";
import { createPlatformLifecycleRecorder } from "../../../platform/neo-api/src/shared/platform/domain-observability";
import { listBuyerSavedIntents, notificationConsentForBuyer, saveBuyerIntent, setBuyerNotificationConsent, type NotificationPurpose } from "../../../platform/neo-api/src/shared/saved-intents";
import type { RuntimeEnv } from "../../../platform/neo-api/src/shared/env";
import { catalogueToolFact, compileConversationToolPlan, CONVERSATION_TOOL_REGISTRY_VERSION, executeConversationReadPlan, executeRegisteredConversationAction, mergeRequiredConversationTools, type ConversationOrderStatusContext, type BuyerSavedCartToolFact, type BuyerPendingCheckoutToolFact, type BuyerOrderRemedyActionToolFact, type BuyerOrderReviewActionToolFact, type BuyerReturnCaseActionToolFact, type PrivacyDeletionActionFact, type HumanSupportActionFact, type ConversationReadPlanResult, type ConversationToolExecution, type CatalogueToolFact, type OrderStatusToolFact, type SellerOrderDetailToolFact, type SellerOrderListToolFact, type SellerOrderSummaryToolFact, type SellerPayoutSummaryToolFact, type SellerCustomerDetailToolFact, type SellerCustomerListToolFact, type SellerCustomerSummaryToolFact, type SellerWorkspaceStatusToolFact, type SellerProductDraftCheckpointInput } from "../../../platform/neo-api/src/shared/conversation-plan";
import { executeMerchantSystemSellerRead, parseMerchantSystemSellerReadRequest, type MerchantSystemSellerReadRequest } from "../../../platform/neo-api/src/commerce/merchant-system-seller-reads";
import type { MerchantSystemConnectorRegistry } from "../../../platform/neo-api/src/commerce/merchant-system-connectors";
import { CONVERSATION_CONTEXT_SCHEMA_VERSION, CONVERSATION_RUNTIME_VERSION, DEFAULT_APPLICATION_RELEASE, createConversationActionReplayBinding, conversationBuyerActionReplayEvidence, recordConversationReplayEnvelope, type ConversationActionReplayBinding } from "../../../platform/neo-api/src/shared/conversation-replay";
import { closeBuyerCommerceConversationGoals, openConversationGoals, recordConversationToolRuns, syncConversationGoals } from "../../../platform/neo-api/src/shared/conversation-goals";
import { latestBuyerDiscoveryOutcome, recordConversationShadowTurn, recordSellerWorkflowShadowTurn } from "../../../platform/neo-api/src/shared/conversation-shadow";
import { parseBuyerProductReference, parseBuyerGoalTerminalRequest, parseBuyerWorkflowReference, parseSellerWorkflowReference, resolveBoundedBuyerProductReference, resolveBoundedBuyerGoalTerminalRequest, resolveBoundedBuyerWorkflowReference, resolveBoundedSellerWorkflowReference, resolveLatestSellerWorkflowReference, type BoundedSellerWorkflowReferenceResolution, type SellerWorkflow, type BuyerGoalTerminalOperation } from "../../../platform/neo-api/src/shared/conversation-reference";
import { ASSISTANT_CONSTRAINT_KINDS, ASSISTANT_CONSTRAINT_OPERATIONS, ASSISTANT_DIALOGUE_ACTS, ASSISTANT_GOAL_OPERATIONS, ASSISTANT_REFERENCE_TYPES, SEMANTIC_TURN_DELTA_VERSION, applyBuyerDiscoveryDialoguePolicy, type SemanticTurnDelta } from "../../../platform/neo-api/src/shared/conversation-policy";
import { composeGroundedBuyerDiscoveryResponse, composeGroundedOrderTrackingResponse, composeGroundedSellerOrderResponse, composeGroundedSellerPayoutResponse, composeGroundedSellerCustomerResponse, composeGroundedSellerWorkspaceStatusResponse, composeGroundedSellerProductResponse, composeGroundedPrivacyDeletionResponse, composeGroundedHumanSupportResponse, composeGroundedSellerActionResponse, composeGroundedWorkflowResponse, type GroundedBuyerDiscoveryResponse, type GroundedResponseFact, type GroundedWorkflowResponseInput } from "../../../platform/neo-api/src/shared/conversation-response";
import { groupDealPageByCode, type GroupDealPage } from "../../../platform/neo-api/src/commerce/group-deals";
import { BuyerGroupDealActionError, confirmGroupDealParticipation, stageGroupDealParticipation } from "../../../platform/neo-api/src/commerce/buyer-conversation-actions";
import { BUYER_CHECKOUT_FLOW_KEY, DELIVERY_ADDRESS_FLOW_CONTRACT, DELIVERY_ADDRESS_FLOW_KEY, DELIVERY_ADDRESS_FLOW_START_SCREEN, isDeliveryAddressFlowKey, isBuyerCheckoutFlowKey, isPaymentMethodFlowKey, isSellerIdentityFlowKey, PAYMENT_METHOD_FLOW_CONTRACT, PAYMENT_METHOD_FLOW_KEY, PAYMENT_METHOD_FLOW_START_SCREEN, SELLER_IDENTITY_FLOW_CONTRACT, SELLER_IDENTITY_FLOW_KEY, SELLER_IDENTITY_FLOW_START_SCREEN, validateDeliveryAddressFlowResponse, validateBuyerCheckoutFlowResponse, validatePaymentMethodFlowResponse, WhatsAppFlowContractError, type ValidatedDeliveryAddressFlowResponse, type ValidatedPaymentMethodFlowResponse, type BuyerCheckoutDiscoveryFilters, type WhatsAppFlowSubjectType } from "../../../platform/neo-api/src/shared/whatsapp-flow-contracts";
import { BuyerCheckoutFlowError, completeBuyerCheckoutFlowSession, createBuyerCheckoutFlowSession, validateBuyerCheckoutFlowCompletion } from "./buyer-checkout-flow";
import { digestWhatsAppFlowToken, issueWhatsAppFlowToken, verifyWhatsAppFlowToken, WhatsAppFlowTokenError } from "../../../platform/neo-api/src/shared/whatsapp-flow-token";
import { changeSellerShopNameOnceAction, executeSellerOrderFulfilmentAction, normalizeSellerShopName, openSellerProtectedHandoffAction, publishSellerProductAction, queueSellerCustomerFollowUpAction, type SellerOrderFulfilmentActionFact } from "../../../platform/neo-api/src/commerce/seller-conversation-actions";
import { createSellerAuthChallenge, sellerVerifyPath } from "../../../platform/neo-api/src/commerce/seller-auth";
import { issueSellerHandoffPath } from "../../../platform/neo-api/src/commerce/seller-handoff-link";
import { BuyerOrderRemedyError, buyerOrderCancellationEligibility, buyerOrderRefundEligibility, calculateOrderTotals, cancelUnpaidOrderByBuyer, cartLockKey, createOrderFromCart, createOrderFromVariant, getBuyerCart, getOrder, getOrderByNumber, orderDisplayName, ordersForMerchant, replaceActiveBuyerCart, requestOrderRefundByBuyer, type CartRecord, type OrderRecord } from "../../../platform/neo-api/src/commerce/orders";
import { getPayment, initiatePayment, paymentForOrder, processPaymentWebhook, processPaymentWebhookEvent, queuePaymentInitialization, submitPaymentReceipt, type PaymentProvider, type PaymentRecord, type PaymentWebhookEvent } from "../../../platform/neo-api/src/shared/payments";
import { PendingActionError, beginPendingActionExecution, cancelPendingAction, completePendingAction, completedPendingAction, createPendingCancelOrderAction, createPendingPlaceOrderAction, createPendingPrivacyDeletionRequestAction, createPendingRefundRequestAction, getPendingAction, invalidatePendingAction, latestOpenPendingAction, parsePendingActionCancellation, parsePendingActionConfirmation, parsePendingGroupDealParticipationConfirmation, parsePendingOrderRemedyConfirmation, parsePendingPrivacyDeletionCancellation, parsePendingPrivacyDeletionConfirmation, pendingActionCancellationId, pendingActionConfirmationId, pendingGroupDealParticipationConfirmationId, pendingPrivacyDeletionConfirmationId, validatePendingActionConfirmation, type PendingActionRecord, type PendingCancelOrderPayload, type PendingPlaceOrderPayload, type PendingGroupDealParticipationPayload, type PendingRefundRequestPayload, type PendingPrivacyDeletionRequestPayload, type StagedDeliveryAddress } from "../../../platform/neo-api/src/shared/pending-actions";
import { creatorPayoutsForCreator, merchantPayoutReadSnapshot } from "../../../platform/neo-api/src/commerce/payouts";
import { inOrder, inOrderOnOneLine } from "../../../platform/neo-api/src/shared/words-in-order";
import { activePayoutAccountForMerchant } from "../../../platform/neo-api/src/shared/identity";
import { payoutTransferAttemptsForOwner } from "../../../platform/neo-api/src/shared/payout-execution";
import { payoutEligibilityForOwner } from "../../../platform/neo-api/src/shared/payout-verification";
import { canonicalEntryFromVerifiedRoute, canonicalParticipantPhoneKeyOf, insertCanonicalUser, isCanonicalParticipantTenant, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import { createPrivacyDeletionRequest, getPrivacyRequest, privacyDeletionRequestForPhone, type PrivacyRequestRecord } from "../../../platform/neo-api/src/shared/privacy";
import { privacyDeletionChannelAdapter, privacyDeletionReviewBody, type PrivacyChannelOutcome, type PrivacyDeletionChannelAdapter } from "../../../platform/neo-api/src/shared/privacy-channel-adapter";
import { orderRemedyCancellationSummary, orderRemedyChannelAdapter, orderRemedyRefundStatus, orderRemedyRefundSummary, type OrderRemedyChannelAdapter, type OrderRemedyChannelOutcome } from "../../../platform/neo-api/src/shared/order-remedy-channel-adapter";
import { rankPersonalisedDiscovery } from "../../../platform/neo-api/src/shared/retention-personalization";
import { createOrderReview, reviewForOrder, type ReviewRecord } from "../../../platform/neo-api/src/commerce/reviews";
import { latestReturnCaseForOrder, openReturnCase } from "../../../platform/neo-api/src/commerce/disputes";
import { creatorForUser, type CreatorRecord } from "../../../platform/neo-api/src/commerce/creators";
import { nextSellerOrderAction, sellerOrderNoActionCopy, type SellerOrderActionIntent } from "../../../platform/neo-api/src/commerce/seller-orders";
import { getSellerAttentionSummary } from "../../../platform/neo-api/src/commerce/seller-attention";
import { latestPendingShipmentQuote, quotePendingOrderDelivery, shipmentBookingStateForQuote, shipmentForOrder, shipmentQuoteAddresses, type LogisticsProvider, type ShipmentQuoteRecord } from "../../../platform/neo-api/src/shared/shipments";
import { isHumanSupportRequest, openSupportCase, openSupportCaseForSession, type SupportCaseRecord } from "../../../platform/neo-api/src/shared/support";
import { supportChannelAdapter, type SupportChannelAdapter, type SupportChannelOutcome } from "../../../platform/neo-api/src/shared/support-channel-adapter";
import { productVariantIdForRetailerId, syncedMetaCatalogItems } from "../../../platform/neo-api/src/commerce/meta-commerce";
import type { MerchantNinVerificationOutcome } from "../../../platform/neo-api/src/shared/nin-verification";
import { createPrivateUpload, findPrivateUpload, keepUnfinishedUpload, privateUploadPath, productImageIdFromPath, productImagePath, removePrivateUpload, UploadStorageTimeoutError, type UploadStorage } from "../../../platform/neo-api/src/shared/uploads";
import { COMMERCE_PLANNER_SCHEMA_VERSION, CONVERSATION_INTENT_TYPES, CONVERSATION_STATE_PATHS, CONVERSATION_TOOL_NAMES, applyConversationDecision, buyerSearchQuery, detectConversationFailures, emptyCommerceSessionState, insertConversationDecision, recordConversationProcessingFailure, syncCommerceSessionState, validateRequiredTools, type CommerceSessionState, type ConversationDecisionTrace, type ConversationEntities, type ConversationIntentDecision, type ConversationIntentType, type ConversationStateChange, type ConversationStatePath, type ConversationToolName } from "../../../platform/neo-api/src/shared/conversation-state";
import type { ChatIntent, ChatRoleContext, ConversationReplyMode, ConversationAction, ConversationPlanner, ConversationPlannerInput, ConversationPlan, OpenAiConversationPlannerConfig, CatalogueAiProvider, ChatSessionRecord, MessageEventRecord, BuyerRecommendation, WebhookEventRow, BuyerReturnMetadata, ExternalBuyerRecommendation, BuyerDiscoveryMetadata, ChatMetadata, SellerRegistrationMetadata, ProductCreationMetadata, SellerOrdersMetadata, SellerCustomersMetadata, WhatsAppOutboundMessageContent, ChatSessionRow, MessageEventRow, ConversationToolExecutionSnapshot, CatalogueDraft } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { optional, required, DEFAULT_OPENAI_API_BASE_URL, DEFAULT_OPENAI_CONVERSATION_MODEL, createOpenAiConversationPlannerProvider, mockWhatsAppProvider, verifyAndParseWhatsAppWebhook, redactSensitiveIdentityEvent, isSensitiveIdentityMessage, shortText, assertMessageType, requireMessageContent, outboundMessageBody, isSensitiveStructuredKey, stringValue, numberValue, arrayValue, recordValue, positiveInteger } from "../../../platform/neo-api/src/shared/whatsapp-provider";
import { composeGreetingReply, createOpenAiGreetingWriter, fallbackGreeting, normalizeGreetingText, type GreetingReply } from "../../../platform/neo-api/src/shared/conversation-greeting";
import { claimsFollowUp, UNSAVED_FOLLOW_UP, unprovenPaymentReply, asksAboutWebAccess, CONVERSATIONAL_ACTS, CONVERSATIONAL_REPLY_CHECK_PROMPT_VERSION, CONVERSATIONAL_REPLY_PROMPT_VERSION, composeConversationalReply, createOpenAiConversationalReplyChecker, createOpenAiConversationalReplyWriter, fallbackConversationalReply, type ConversationalAct, type ConversationalReply, type ConversationalReplyContext, type ConversationHistory, type NeoCapability, checkClarificationQuestion, type ClarificationQuestionCheck } from "../../../platform/neo-api/src/shared/conversation-about-neo";
import { composeWebLookupReply, detectWebLookupRequest, formatWebLookupUnavailableReply, type WebLookupProvider, type WebLookupReplyResult } from "../../../platform/neo-api/src/shared/conversation-web-lookup";
import { commerceChatCapabilities } from "./commerce-capabilities";
import { nativeRecent } from "./native-context";
import { nativeDecides, nativeDecision, nativeDecisionPayload, nativePayload, nativePlan } from "./native-router";
import { TURN_CAPABILITIES, capabilitiesForTurn, offeredVocabulary, plannerInstructions, withinCapabilities, type TurnCapabilityId } from "../../../platform/neo-api/src/shared/turn-capabilities";
import type { WhatsAppInboundWebhookEvent, WhatsAppProvider, WhatsAppOutboundMessage, WhatsAppOutboundDelivery, WhatsAppOutboundMessagePayload } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES, offerIdFromControlId, renderPresentation, resolveOfferReply, type Interaction, type InteractionChoice, type InteractionScope, type PresentationOffer } from "../../../platform/neo-api/src/shared/presentation";
import { TURN_PURPOSES, withoutBoundChoiceState } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { isHomesDemandIntent, namesSelfContain, readHomesDetails } from "../../../platform/neo-api/src/homes/homes-language";
import { isWatchRequest, outsideShopIntent, outsideShopTurn } from "./outside-shop-turn";
import { asksForPriceWatch, handlePriceWatchTap, isPriceWatchControl, offerPriceWatch } from "./price-watch";
import { listingIntent as ownListingIntent, listingView } from "./listing-view";
import { privateSale, saleAction, saleFollowUp, saleFields, saleDescription, type SalePhoto } from "./private-sale";
import { REMINDER_WAITING, reminderReviewCancel, reminderWaiting, taskConversation } from "./task-conversation";
import { presentPrivateReply } from "./private-presentation";
import { asksAboutPhoto, recentPhoto } from "./shopping-photo-reference";
import { expired as expiredPrivateReply, openItemsFor, preparePrivateTurn, privateRouteAllowed, verifiedPrivateHomesRoute, type PrivateTurnOptions } from "./private-turn";
import { offlineHomeReading } from "./offline-home-reading";
import { preparePreferenceTurn, replyPreferencesFor } from "./preference-turn";
import { activityIntent, activityView } from "./activity-turn";
import { loadSavedRecords, savedRecordReply, type SavedRecords } from "./saved-record-turn";
import { recordTurnOutcome, type TurnContinuityScope } from "./turn-continuity";
import { itemDeliveryIntent, itemDeliveryTurn } from "./item-delivery-turn";
import { itemInterestIntent, itemInterestReply, type InterestDestination } from "./item-interest-turn";
import { publicHousingSearch } from "../../../platform/neo-api/src/homes/public-housing-search";
import { browsePersonalItem } from "../../../platform/neo-api/src/commerce/item-matching";
import { asksToWatchPrice, buyerWant, handleSavedRequestTurn, namedProduct, priceTrackOffer, savedRequestIntent, savedRequestProduct } from "./saved-requests";
import { applyNotificationCommand, hasAppliedNotificationStop, notificationCommandReply, parseNotificationCommand } from "../../../platform/neo-api/src/shared/notifications/preferences";
import { bindChoices, choiceSubjectVersion, isBoundControlId, resolveBoundChoice, tappedLabel, TAP_ONLY_REPLY } from "./commerce-bound-choices";
import { AsyncLocalStorage } from "node:async_hooks";

const CONVERSATION_HISTORY_MAX_AGE_MS = 90 * 86_400_000;
export const CONVERSATION_PLANNER_PROMPT_VERSION = "neo-whatsapp-planner-prompt-v30" as const;

const SHOP_PRODUCTS_CHOICE: FeatureChoice = { feature: "shopping", id: "Shop products", title: "Shop products" };

export const CONVERSATION_PLANNER_SCHEMA_VERSION = COMMERCE_PLANNER_SCHEMA_VERSION;


const ACTIVE_CONVERSATION_TTL_MS = 30 * 60 * 1_000;

const CHAT_INTENTS: ChatIntent[] = ["seller_registration", "product_creation", "seller_payouts", "seller_orders", "seller_customers", "buyer_discovery", "order_tracking", "privacy_request", "unknown"];

const CHAT_ROLE_CONTEXTS: ChatRoleContext[] = ["buyer", "seller", "unknown"];

const CONVERSATION_REPLY_MODES: ConversationReplyMode[] = ["text", "button", "list", "cta_url"];

const CONVERSATION_ACTIONS: ConversationAction[] = ["none", "payment_mark_paid", "share_group_deal"];

export const mockConversationPlanner: ConversationPlanner = {
  name: "mock",
  model: "mock",
  promptVersion: CONVERSATION_PLANNER_PROMPT_VERSION,
  schemaVersion: CONVERSATION_PLANNER_SCHEMA_VERSION,
  plan(input) {
    const intent = chatIntentValue(input.session?.currentIntent) ?? "unknown";
    // Offline only: with no model to name a product, a request in so many words names itself. Live planners never use this.
    const asksFor = intent === "buyer_discovery" && /^(?:please )?(?:find|search for|look for|show me|i (?:want|need)|i'm looking for|do you have)\b/i.test(input.body?.trim() ?? "")
      && !isContextualBuyerProductFollowUp(input.body);
    const home = input.messageType === "text" && input.offered?.includes("homes") ? offlineHomeReading(input.body ?? "", input.openItems) : undefined;

    return {
      ...(asksFor ? { extractedEntities: { productQuery: input.body?.trim() } } : {}),
      ...(home ? { ...home, conversationalAct: "none" as const } : {}),
      intent: home ? "unknown" : intent,
      roleContext: input.session?.roleContext ?? "unknown",
      confidence: 0,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "mock planner keeps the active session route only",
    };
  },
};

const withheldTurnPlanner: ConversationPlanner = {
  ...mockConversationPlanner,
  name: "withheld",
  plan: () => ({ ...groundGreetingPlan(undefined), reason: "The message was withheld before planning" }),
};

function pausedSupportPlan(session: ConversationPlannerInput["session"]): ConversationPlan {
  return {
    intent: "unknown",
    roleContext: session?.roleContext ?? "unknown",
    confidence: 1,
    replyMode: "text",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    language: "en-NG",
    reason: "route the current message to an open human support case",
  };
}

function groundGreetingPlan(session: ConversationPlannerInput["session"]): ConversationPlan {
  return {
    intent: "unknown",
    roleContext: session?.roleContext ?? "unknown",
    confidence: 1,
    replyMode: "button",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    language: "en-NG",
    reason: "deterministic context-aware greeting",
    intents: [{ type: "general_conversation", confidence: 1 }],
    extractedEntities: {},
    proposedStateChanges: [],
    requiredTools: [],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Greet naturally without changing or interrupting active commerce work.",
  };
}

/** Questions Neo's own code asks. Each is defined once so the fixed-question check cannot drift from where it is asked. */
const ASK_WHAT_TO_BUY = "What would you like to buy?";
const ASK_BUYING_OR_SELLING = "Are you buying or selling?";
const ASK_CATEGORY_OR_PRODUCT = "Choose a category or type a product.";
const ASK_WHAT_TO_BUY_OR_BROWSE = `${ASK_WHAT_TO_BUY} ${ASK_CATEGORY_OR_PRODUCT}`;

function groundCategoryBrowsePlan(session: ConversationPlannerInput["session"]): ConversationPlan {
  return {
    intent: "buyer_discovery",
    roleContext: "buyer",
    confidence: 1,
    replyMode: "list",
    action: "none",
    selectionIndex: 0,
    needsClarification: true,
    clarificationQuestion: ASK_CATEGORY_OR_PRODUCT,
    language: "en-NG",
    reason: "deterministic category browse request",
    intents: [{ type: "search_products", confidence: 1 }],
    extractedEntities: {},
    proposedStateChanges: [],
    requiredTools: [],
    missingInformation: [ASK_CATEGORY_OR_PRODUCT],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Show the bounded category list without searching or changing durable commerce records.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["switch_goal"],
      goal: { operation: "switch", type: "buyer_product_discovery" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "ask_one_targeted_question",
    },
  };
}

function groundSellerEntryPlan(): ConversationPlan {
  return {
    intent: "seller_registration", roleContext: "seller", confidence: 1, replyMode: "text",
    action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "",
    language: "en-NG", reason: "Check existing shop access only.",
  };
}

function groundForwardedSellerProductPlan(): ConversationPlan {
  return {
    intent: "product_creation",
    roleContext: "seller",
    confidence: 1,
    replyMode: "button",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    language: "en-NG",
    reason: "deterministic forwarded seller product intake",
    intents: [{ type: "seller_action", confidence: 1 }],
    extractedEntities: {},
    proposedStateChanges: [],
    requiredTools: [],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Extract only the forwarded seller content into an unpublished product draft and require review before publication.",
  };
}

function groundSelectedCategoryPlan(category: string, body: string): ConversationPlan {
  const groupDeals = category === "Group deals";
  const price = parseNigerianPriceConstraint(body);
  const extractedEntities = {
    productQuery: category,
    ...(price?.minimumPriceNaira === undefined ? {} : { minimumPriceNaira: price.minimumPriceNaira }),
    ...(price?.maximumPriceNaira === undefined ? {} : { maximumPriceNaira: price.maximumPriceNaira }),
  };
  const constraints: SemanticTurnDelta["constraints"] = [
    { kind: "product", operation: "replace", value: category },
    ...(price?.minimumPriceNaira === undefined
      ? []
      : [{ kind: "minimum_price_naira" as const, operation: "replace" as const, value: price.minimumPriceNaira }]),
    ...(price?.maximumPriceNaira === undefined
      ? []
      : [{ kind: "maximum_price_naira" as const, operation: "replace" as const, value: price.maximumPriceNaira }]),
  ];
  return {
    intent: "buyer_discovery",
    roleContext: "buyer",
    confidence: 1,
    replyMode: "list",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    language: "en-NG",
    reason: "deterministic bounded category selection",
    intents: [{ type: groupDeals ? "search_group_deals" : "search_products", confidence: 1 }],
    extractedEntities,
    proposedStateChanges: [],
    requiredTools: [groupDeals ? "search_active_group_deals" : "search_products"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: groupDeals
      ? "Search the public active group-deal read model and report only the exact grounded outcome."
      : "Search the selected catalogue category and report only current in-stock products.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      // The switch still clears the earlier search's filters, but a menu pick is not announced as a "fresh search".
      dialogueActs: ["search"],
      goal: { operation: "switch", type: groupDeals ? "buyer_group_deal_discovery" : "buyer_product_discovery" },
      constraints,
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

function groundCheckoutRetryPlan(): ConversationPlan {
  return {
    intent: "buyer_discovery",
    roleContext: "buyer",
    confidence: 1,
    replyMode: "button",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    language: "en-NG",
    reason: "deterministic WhatsApp checkout retry",
    intents: [{ type: "read_buyer_pre_action", confidence: 1 }],
    extractedEntities: {},
    proposedStateChanges: [],
    requiredTools: [],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Resume the selected product in the native buyer checkout Flow without creating an order.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["resume_goal"],
      goal: { operation: "resume", type: "buyer_product_discovery" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundHumanSupportEscalationPlan(plan: ConversationPlan, existingCase: boolean): ConversationPlan {
  return {
    ...plan,
    intent: "unknown",
    roleContext: plan.roleContext,
    confidence: 1,
    replyMode: "text",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    language: "en-NG",
    reason: existingCase ? "user is addressing an open human support case" : "user requested a human support case",
    intents: [{ type: "human_support_request", confidence: 1 }],
    requiredTools: ["request_human_support"],
    proposedStateChanges: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Open or append to the exact requester-bound support case, report its SLA and automation scope, and keep unrelated Neo activity available unless an explicit whole-conversation hold applies.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["request_support"],
      goal: { operation: existingCase ? "continue" : "start", type: "human_support_escalation" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

function isValidatedHumanSupportEscalationPlan(plan: ConversationPlan): boolean {
  const delta = plan.semanticDelta;
  return plan.action === "none"
    && !plan.requiresConfirmation
    && plan.intents?.length === 1
    && plan.intents[0]?.type === "human_support_request"
    && plan.requiredTools?.length === 1
    && plan.requiredTools[0] === "request_human_support"
    && delta?.goal.type === "human_support_escalation"
    && (delta.goal.operation === "start" || delta.goal.operation === "continue")
    && delta.dialogueActs.length === 1
    && delta.dialogueActs[0] === "request_support"
    && delta.constraints.length === 0
    && delta.reference?.type === "active_goal"
    && delta.clarification === "proceed";
}

function plannerFailureRecoveryPlan(session: ConversationPlannerInput["session"]): ConversationPlan {
  return {
    intent: chatIntentValue(session?.currentIntent) ?? "unknown",
    roleContext: session?.roleContext ?? "unknown",
    confidence: 0,
    replyMode: "text",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    language: "en-NG",
    reason: "planner unavailable; preserve state and request a safe retry",
    intents: [{ type: "unknown", confidence: 0 }],
    extractedEntities: {},
    proposedStateChanges: [],
    requiredTools: [],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Make no commerce changes and ask the user to retry the product search.",
  };
}

export function createConversationPlannerFromEnv(env: RuntimeEnv): ConversationPlanner | undefined {
  if (env.MOCK_AI_PROVIDER) {
    return undefined;
  }

  const provider = optional(env.AI_DRAFT_PROVIDER) ?? "openai";

  if (provider === "openai") {
    const create = env.APP_ENV === "staging" && env.STAGING_NATIVE_PLANNER_ENABLED ? createNativeConversationPlanner : createOpenAiConversationPlanner;
    return create({
      apiKey: required(env.OPENAI_API_KEY ?? env.AI_DRAFT_API_KEY ?? env.DEEPSEEK_API_KEY, "OpenAI or DeepSeek API key"),
      model: env.AI_DRAFT_MODEL,
      baseUrl: env.AI_DRAFT_BASE_URL,
    });
  }

  throw new Error(`Unsupported AI_DRAFT_PROVIDER for conversation planning: ${provider}.`);
}

export function createOpenAiConversationPlanner(config: OpenAiConversationPlannerConfig): ConversationPlanner {
  return buildPlanner(config, false);
}

export function createNativeConversationPlanner(config: OpenAiConversationPlannerConfig): ConversationPlanner {
  return buildPlanner(config, true);
}

// The second Native request fills in home details only.
const askedFor = (input: ConversationPlannerInput): readonly TurnCapabilityId[] => input.decided ? ["homes"] : plannerCapabilities(input);

/** The first Native decision has no tool to start a home search, so the full request reads a message that may want one. This decides only who reads it. */
const mayStartHome = (input: ConversationPlannerInput) => plannerCapabilities(input).includes("homes") && MENTIONS_HOME.test(input.body ?? "")
  && (isHomesDemandIntent(input.body ?? "") || !input.savedRecords?.some(record => record.kind === "home_search"));

/** Both safety checks, then the saved record or overview the person meant if they leave the turn neutral. */
function decidedPlan(decision: ReturnType<typeof nativeDecision>, input: ConversationPlannerInput): ConversationPlan {
  const allowed = withinCapabilities(normalizeConversationPlan(decision.raw), plannerCapabilities(input));
  const checked = constrainConversationPlan(allowed, input);
  // The safety rules read the message too. When they make something else of it, theirs stands and no record is opened.
  const opens = (decision.record || decision.overview) && !isWithheldMessage(input.body) && plannerCapabilities(input).includes("activities")
    && !allowed.unclear && !allowed.needsClarification && checked.intent === "unknown" && checked.action === "none"
    && !checked.requiredTools?.length && !checked.requiresConfirmation && !checked.confirmationProvided && !checked.proposedStateChanges?.length;
  // Neo marks any plan without an intent as a question to ask. Opening a record is not one.
  return { ...(opens ? { ...allowed, needsClarification: false, clarificationQuestion: "",
      ...(decision.record ? { savedRecord: decision.record } : { showSaved: decision.overview }) } : checked),
    plannerTurn: decision.turn };
}

const PLANNER_TURNS_KEPT_MS = 3 * 24 * 60 * 60_000;

function buildPlanner(config: OpenAiConversationPlannerConfig, native: boolean): ConversationPlanner {
  const fields = (input: ConversationPlannerInput) => plannerFormat(input).schema.properties;
  return { usesRecentHistory: native, usesSavedRecords: native, ...createOpenAiConversationPlannerProvider(config, native ? {
    first: {
      payload: (model, input) => nativeDecides(input, plannerCapabilities(input)) && !mayStartHome(input)
        ? nativeDecisionPayload(model, input, plannerCapabilities(input)) : undefined,
      next: (output, input) => {
        const decision = nativeDecision(output, input, plannerCapabilities(input));
        const plan = decidedPlan(decision, input);
        // A home alert, or a new detail for the one saved home, needs the words read once more.
        const homes = input.savedRecords?.filter(record => record.kind === "home_search") ?? [];
        const needsDetails = plan.purpose === "request_home_alert"
          || (plan.savedRecord?.kind === "home_search" && plan.savedRecord.operation === "revise" && homes.length === 1);
        return needsDetails && plannerCapabilities(input).includes("homes") ? { input: { ...input, decided: plan } } : { plan };
      },
      // The decision already stands, so losing the details costs only the details.
      fallback: input => input.decided,
    },
    payload: (model, input) => nativePayload(model, input, askedFor(input), fields(input)),
    interpret: (output, input) => {
      // The safety rules below still see everything this person was offered.
      const offered = plannerCapabilities(input);
      const plan = isWithheldMessage(input.body) ? output : nativePlan(output, askedFor(input), fields(input));
      const decided = input.decided;
      if (decided) {
        // The decision stands. Only the home details come from this answer.
        const details = normalizeConversationPlan(plan);
        const entities = details.extractedEntities;
        const changed = Boolean(entities?.location || entities?.size || entities?.maximumPriceNaira || entities?.otherWishes);
        if (decided.savedRecord) {
          if (!changed) return decided;
          const { savedRecord: _opened, ...rest } = decided;
          return { ...rest, purpose: "change_home" as const, extractedEntities: entities, ...(details.openItem && { openItem: details.openItem }) };
        }
        return { ...decided, ...(entities && { extractedEntities: entities }), ...(details.openItem && { openItem: details.openItem }) };
      }
      const checked = withinCapabilities(normalizeConversationPlan(plan), offered);
      return checked.unclear ? checked : constrainConversationPlan(checked, input);
    },
    promptVersion: "neo-native-router-v3",
    schemaVersion: "neo-native-decision-v2",
  } : {
    payload: openAiConversationPlannerPayload,
    interpret: (output, input) => constrainConversationPlan(withinCapabilities(normalizeConversationPlan(output), plannerCapabilities(input)), input),
    promptVersion: CONVERSATION_PLANNER_PROMPT_VERSION,
    schemaVersion: CONVERSATION_PLANNER_SCHEMA_VERSION,
  }), greet: createOpenAiGreetingWriter(config), converse: createOpenAiConversationalReplyWriter(config), checkReply: createOpenAiConversationalReplyChecker(config),
    assist: createOpenAiAssistant({ apiKey: config.apiKey ?? "", model: optional(config.model) ?? DEFAULT_OPENAI_CONVERSATION_MODEL, baseUrl: optional(config.baseUrl) ?? DEFAULT_OPENAI_API_BASE_URL }) };
}

export const mockCatalogueAiProvider: CatalogueAiProvider = {
  name: "mock",
  generateProductDraft(input) {
    return generateMockCatalogueDraft(input);
  },
};

export type PersonalShoppingOptions = PrivateTurnOptions & {
  homesBrowseTenantId?: string;
  interestSite?: InterestDestination;
  deliveryUrl?: string;
  itemAlertsAvailable?: boolean;
    /** True only where price drop notices are composed to run. */
    priceAlertsAvailable?: boolean;
  publicItemLink?: (db: AppDatabase, reference: string, version: number) => Promise<string | undefined>;
};

export async function ingestWhatsAppWebhook(
  db: AppDatabase,
  input: PersonalShoppingOptions & {
    rawBody?: string;
    signature?: string;
    verifiedEvent?: WhatsAppInboundWebhookEvent;
    provider?: WhatsAppProvider;
    aiProvider?: CatalogueAiProvider;
    conversationPlanner?: ConversationPlanner;
    applicationRelease?: string;
    paymentProvider?: PaymentProvider;
    paymentDeliveryMode?: DeliveryMode;
    logisticsProvider?: LogisticsProvider;
    logisticsDeliveryMode?: DeliveryMode;
    appUrl?: string;
    metaCatalogId?: string;
    addressFlowId?: string;
    paymentFlowId?: string;
    buyerCheckoutFlowId?: string;
    buyerCheckoutFlowEnabled?: boolean;
    sellerCatalogImportEnabled?: boolean;
    verificationFlowId?: string;
    identityHashSecret?: string;
    uploadStorage?: UploadStorage;
    payoutTransfersEnabled?: boolean;
    automatedCommerceWritesEnabled?: boolean;
    commerceEnabled?: boolean;
    webLookupEnabled?: boolean;
    assistantToolsEnabled?: boolean;
    webLookupProvider?: WebLookupProvider;
    stagingCommerceEnv?: RuntimeEnv;
    assistantDialoguePolicyEnabled?: boolean;
    assistantGroundedResponseEnabled?: boolean;
    retentionSellerAttentionEnabled?: boolean;
    retentionPostPurchaseEnabled?: boolean;
    retentionReorderEnabled?: boolean;
    retentionSavedIntentsEnabled?: boolean;
    retentionAlertsEnabled?: boolean;
    retentionPersonalizationEnabled?: boolean;
    salePhoto?: SalePhoto;
    ownerEntry?: (route: { tenantId: string; routeId: string }) => Promise<string | undefined>;
    /** Private product requests (#976). Only the local Lab turns this on. */
    savedRequestsEnabled?: boolean;
    supplyOrchestrator?: CommerceSupplyOrchestrator;
    supplyComparisonEnabled?: boolean;
    conversationReadPlanExecutor?: typeof executeConversationReadPlan;
    merchantSystemConnectorRegistry?: MerchantSystemConnectorRegistry;
    privacyChannelAdapter?: PrivacyDeletionChannelAdapter;
    supportChannelAdapter?: SupportChannelAdapter;
    orderRemedyChannelAdapter?: OrderRemedyChannelAdapter;
    inboxEvent?: { id: string; tenantId?: string; domain?: string; conversationKey?: string; occurredAt: string; providerSequence?: string; receiptOrder: number; traceId?: string };
    scenarioId?: string;
    lateEvent?: boolean;
  },
): Promise<{
  session: ChatSessionRecord;
  message: MessageEventRecord;
  duplicate: boolean;
  outboundMessage?: MessageEventRecord;
  merchant?: MerchantRecord;
  store?: StoreRecord;
  product?: ProductRecord;
  variant?: ProductVariantRecord;
  recommendations?: BuyerRecommendation[];
  selectedRecommendation?: BuyerRecommendation;
  order?: OrderRecord;
  payment?: PaymentRecord;
  privacyRequest?: PrivacyRequestRecord;
  supportCase?: SupportCaseRecord;
}> {
  const provider = input.provider ?? mockWhatsAppProvider;
  const privacyChannelAdapter = input.privacyChannelAdapter ?? privacyDeletionChannelAdapter;
  const selectedSupportChannelAdapter = input.supportChannelAdapter ?? supportChannelAdapter;
  const selectedOrderRemedyChannelAdapter = input.orderRemedyChannelAdapter ?? orderRemedyChannelAdapter;

  const parsedEvent = input.verifiedEvent ?? verifyAndParseWhatsAppWebhook(provider, required(input.rawBody, "WhatsApp webhook body"), input.signature);
  let event = redactSensitiveIdentityEvent(parsedEvent);
  // Without its media, no later step can download the photo, whichever one is waiting for a picture.
  if (isWithheldMessage(event.body)) event = { ...event, media: undefined, mediaUrl: undefined };
  // A withheld message reaches no model: this planner has no way to call one, for the plan, the reply, its check or a photo.
  const conversationPlanner = isWithheldMessage(event.body) ? withheldTurnPlanner : input.conversationPlanner ?? mockConversationPlanner;
  const aiProvider = isWithheldMessage(event.body) ? mockCatalogueAiProvider : input.aiProvider ?? mockCatalogueAiProvider;
  const duplicateBeforePlanning = await db.queryOne<WebhookEventRow>(
    "SELECT message_event_id FROM whatsapp_webhook_events WHERE provider = $1 AND provider_event_id = $2",
    [provider.name, event.eventId],
  );

  if (duplicateBeforePlanning) {
    const message = await getMessageEvent(db, duplicateBeforePlanning.message_event_id);
    const session = await getChatSession(db, message.chatSessionId);
    return { session, message, duplicate: true };
  }

  const now = new Date().toISOString();
  const commerceEnabled = input.commerceEnabled !== false;
  const webLookupLive = Boolean(input.webLookupEnabled && input.webLookupProvider);
  const merchantSystemSellerReadRequest = commerceEnabled && input.merchantSystemConnectorRegistry
    ? parseMerchantSystemSellerReadRequest(event.body ?? "")
    : undefined;
  const turnStartedAt = performance.now();
  const lifecycleRecorder = createPlatformLifecycleRecorder(db, {
    traceId: input.inboxEvent?.traceId ?? (input.inboxEvent ? `inbox:${input.inboxEvent.id}` : `whatsapp:${event.eventId}`),
    tenantId: input.inboxEvent?.tenantId ?? "neo",
    domain: input.inboxEvent?.domain ?? "commerce",
    sourceType: input.inboxEvent ? "inbox_event" : "whatsapp_event",
    sourceId: input.inboxEvent?.id ?? event.eventId,
    provider: provider.name,
  });
  await lifecycleRecorder.record({
    eventKey: `whatsapp:${event.eventId}:conversation.requested`,
    stage: "plan",
    outcome: "started",
    occurredAt: now,
    code: "conversation.requested",
    metadata: {
      channel: "whatsapp",
      messageType: event.messageType,
      ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}),
    },
  });
  const routeConversationIdentity = input.inboxEvent?.conversationKey ? `whatsapp:${input.inboxEvent.conversationKey}` : undefined;
  const previousSession = await latestWhatsAppSession(db, event.fromPhoneNumber, routeConversationIdentity);
  // Who runs a shop is a record. Neither a message, a planner's guess nor an earlier turn can decide it.
  const sender = commerceEnabled ? await findUserByPhoneNumber(db, event.fromPhoneNumber) : undefined;
  const ownsShop = Boolean(sender && await merchantForOwner(db, sender.id));
  const recoverSession = (session: ChatSessionRecord) => commerceEnabled && !ownsShop && !event.flowResponse
    ? withoutShopWork(session, event.body) : recoverDeniedSellerRead(session);
  const existingSession = previousSession && recoverSession(previousSession);
  // Resolve an engine-rendered category-browse offer before any planner/model work, so a matched tap or
  // typed reply (number, ordinal, exact label) performs no model call. Any later turn retires the offer.
  const openCategoryOfferId = existingSession ? readChatMetadata(existingSession).presentation?.categoryBrowseOffer?.offerId : undefined;
  const categoryResolution: CommerceCategoryBrowseResolution = commerceEnabled
    ? await resolveCommerceCategoryBrowseOffer(db, existingSession, event, now)
    : { kind: "none" };
  if (categoryResolution.kind === "stale_tap") {
    return answerTapWithoutTurn(db, { event, provider, now, routeConversationIdentity, inboxEvent: input.lateEvent ? undefined : input.inboxEvent });
  }
  const boundChoice = commerceEnabled && categoryResolution.kind === "none"
    ? await resolveTurnChoice(db, existingSession, event, now)
    : { kind: "none" as const };
  if (boundChoice.kind === "stale_tap" || boundChoice.kind === "repeat_tap" || boundChoice.kind === "repeat_publication" || boundChoice.kind === "stale_publication" || boundChoice.kind === "expired_order_card") {
    return answerTapWithoutTurn(db, {
      event: { ...event, body: boundChoice.label }, controlId: isBoundControlId(event.body?.trim() ?? ""),
      provider, now, routeConversationIdentity, inboxEvent: input.lateEvent ? undefined : input.inboxEvent,
      respond: boundChoice.kind === "repeat_tap"
        ? (transaction, session) => repeatLastChoiceReplies(transaction, session, { provider, appUrl: input.appUrl, now, eventId: event.eventId })
        : boundChoice.kind === "repeat_publication" || boundChoice.kind === "stale_publication"
          ? (transaction, session) => sendPublishedProductReply(transaction, session, provider, now, boundChoice.kind === "stale_publication")
        : boundChoice.kind === "expired_order_card"
          ? (transaction, session) => sendFreshOrderCard(transaction, session, {
            provider, appUrl: input.appUrl, now, eventId: event.eventId, orderId: boundChoice.orderId,
            tap: { controlId: event.body?.trim() ?? "", label: boundChoice.label },
            prefix: "That button had expired, so here is the order as it is now.",
          })
          : (transaction, session) => sendOutOfDateReply(transaction, session, provider, STALE_CHOICE_REPLY, now),
    });
  }
  // The stored message keeps what was typed (a bound tap keeps its row's own reply); only the parsers see the resolved value.
  // A tap during a support hold is stored as its label. The parsers still see the control id, so nothing runs on it.
  const inboundBody = boundChoice.kind === "matched" && boundChoice.tapped ? boundChoice.reply
    : boundChoice.kind === "held_tap" ? boundChoice.label : event.body;
  // An order card names its order, so a quiet spell does not drop the selection its button needs.
  const keepsOrderCard = boundChoice.kind === "matched" && boundChoice.tapped && boundChoice.orderCard;
  if (categoryResolution.kind === "matched") event = { ...event, body: categoryResolution.reply };
  if (boundChoice.kind === "matched") event = { ...event, body: boundChoice.reply };
  const existingUserIdentity = event.forwarded || !commerceEnabled || webLookupLive || input.assistantToolsEnabled
    ? await db.queryOne<{ id: string; identity_state: string }>("SELECT id, identity_state FROM users WHERE phone_number = $1", [event.fromPhoneNumber])
    : undefined;
  const existingSenderMerchant = commerceEnabled && event.forwarded && existingUserIdentity
    ? await merchantForOwner(db, existingUserIdentity.id)
    : undefined;
  const sellerForwardedMessage = Boolean(commerceEnabled && event.forwarded && existingSenderMerchant);
  const sellerForwardedMetaReference = Boolean(commerceEnabled && sellerForwardedMessage && event.referredProduct);
  if (commerceEnabled && parsedEvent.flowResponse) {
    const suppliedFlowKey = optional(parsedEvent.flowResponse.flow_key) ?? optional(parsedEvent.flowResponse.flow_type);
    if (isDeliveryAddressFlowKey(suppliedFlowKey)) {
      event = {
        ...event,
        flowResponse: await validateInboundDeliveryAddressFlow(db, {
          response: parsedEvent.flowResponse,
          session: existingSession,
          tokenSecret: input.identityHashSecret,
          now,
        }),
      };
    } else if (isPaymentMethodFlowKey(suppliedFlowKey)) {
      event = {
        ...event,
        flowResponse: await validateInboundPaymentMethodFlow(db, {
          response: parsedEvent.flowResponse,
          session: existingSession,
          tokenSecret: input.identityHashSecret,
          now,
        }),
      };
    } else if (isBuyerCheckoutFlowKey(suppliedFlowKey)) {
      if (!existingSession?.userId || !input.identityHashSecret) throw new WhatsAppFlowContractError("invalid_response_field", "buyer_checkout WhatsApp Flow is not bound to an active buyer session.");
      let validated;
      try {
        validated = await validateBuyerCheckoutFlowCompletion(db, {
          response: parsedEvent.flowResponse,
          tokenSecret: input.identityHashSecret,
          actorUserId: existingSession.userId,
          chatSessionId: existingSession.id,
          now,
        });
      } catch (error) {
        if (!(error instanceof BuyerCheckoutFlowError) || error.code !== "sensitive_address") throw error;
        return answerTapWithoutTurn(db, {
          event, provider, now, routeConversationIdentity, inboxEvent: input.lateEvent ? undefined : input.inboxEvent,
          respond: (tx, session) => sendOutOfDateReply(tx, session, provider, `Checkout stopped. Open checkout again. ${error.message}`, now),
        });
      }
      event = {
        ...event,
        flowResponse: parsedEvent.flowResponse,
        buyerCheckoutFlowSessionId: validated.session.id,
        buyerCheckoutFlowResultDigest: validated.session.resultDigest,
      };
    } else if (!isSellerIdentityFlowKey(suppliedFlowKey)) {
      throw new WhatsAppFlowContractError("unknown_flow_key", `Unknown WhatsApp Flow key: ${suppliedFlowKey ?? "[missing]"}.`);
    }
  }
  const planningSession = existingSession ? conversationSessionForPlanning(existingSession, keepsOrderCard ? existingSession.lastMessageAt : now) : undefined;
  // A sender the staging check cannot even evaluate (for example a non-Nigerian tester) is treated as refused.
  const checkoutOpen = commerceEnabled && input.automatedCommerceWritesEnabled !== false && supportsInWhatsAppPayment(input.paymentProvider)
    && !await stagingCommerceWriteRefusal(db, input.stagingCommerceEnv, event.fromPhoneNumber).catch(() => "unavailable");
  // Read from the same switches the handlers below obey, so Neo only describes what this chat can do right now.
  const chatCapabilities = commerceChatCapabilities({
    commerceEnabled,
    ownsShop,
    webLookupEnabled: webLookupLive,
    // Paying is promised only when a payment would be let through. Checkout itself stays as open as it was.
    canPayInWhatsApp: checkoutOpen && await Promise.resolve(input.paymentProvider?.acceptsPayment?.(event.fromPhoneNumber) ?? true).catch(() => false),
    appUrlConfigured: Boolean(optional(input.appUrl)),
    sellerVerificationConfigured: commerceEnabled && Boolean(input.verificationFlowId && input.identityHashSecret),
    sellerCatalogImportEnabled: commerceEnabled && input.sellerCatalogImportEnabled,
    retentionSellerAttentionEnabled: commerceEnabled && input.retentionSellerAttentionEnabled,
    retentionPostPurchaseEnabled: commerceEnabled && input.retentionPostPurchaseEnabled,
    retentionReorderEnabled: commerceEnabled && input.retentionReorderEnabled,
    externalSupplyConfigured: commerceEnabled && Boolean(input.supplyOrchestrator),
  });
  const returnIssueMenuRequested = commerceEnabled && isReturnIssueMenuRequest(event.body);
  const returnIssueChoice = commerceEnabled ? returnIssueChoiceFromMessage(event.body) : undefined;
  const requestedPostPurchaseOperation = commerceEnabled && input.retentionPostPurchaseEnabled && !returnIssueMenuRequested && !returnIssueChoice
    ? postPurchaseSupportRequestType(event.body)
    : undefined;
  const savedIntentChoice = commerceEnabled && input.retentionSavedIntentsEnabled && input.retentionAlertsEnabled
    ? savedIntentChoiceFromMessage(event.body)
    : undefined;
  const notificationControl = commerceEnabled && input.retentionAlertsEnabled
    ? notificationControlFromMessage(event.body)
    : undefined;
  const pureGreetingRequested = isGreetingRequest(event.body ?? "");
  const returnLaterContinueRequested = commerceEnabled && isReturnLaterContinueRequest(event.body);
  const returnLaterCloseRequested = commerceEnabled && isReturnLaterCloseRequest(event.body);
  const categoryBrowseRequested = commerceEnabled && isExplicitCategoryBrowseRequest(event.body ?? "");
  const sellerEntryRequested = commerceEnabled && isSellerEntryRequest(event.body);
  const sellerHandoffRequested = commerceEnabled && isSellerHandoffRequest(event.body);
  const activeShopNameChange = commerceEnabled && existingSession
    ? ["shop_name", "shop_name_confirm"].includes(activeConversationMetadata(readChatMetadata(existingSession), existingSession.lastMessageAt, now).sellerRegistration?.step ?? "")
    : false;
  const selectedCategory = commerceEnabled ? selectedBuyerCategory(event.body ?? "") : undefined;
  const checkoutRetryRequested = commerceEnabled && isCheckoutRetryRequest(event.body ?? "");
  const checkoutEditActionId = commerceEnabled ? parsePendingCheckoutEditActionId(event.body) : undefined;
  const buyerItemTrackingRequested = commerceEnabled && isBuyerItemTrackingRequest(event.body);
  const lexicalSupportRequested = !requestedPostPurchaseOperation && isHumanSupportRequest(event.body);
  const existingSupportCase = existingSession ? await openSupportCaseForSession(db, existingSession.id) : undefined;
  const conversationSupportHold = existingSupportCase?.automationScope === "conversation";
  const supportStatusRequested = Boolean(existingSupportCase) && isSupportCaseStatusRequest(event.body);
  const supportUpdateRequested = Boolean(existingSupportCase) && isSupportCaseUpdateRequest(event.body);
  const supportContinueRequested = Boolean(existingSupportCase)
    && existingSupportCase?.automationScope !== "conversation"
    && isSupportContinueRequest(event.body);
  const explicitSupportInteraction = supportStatusRequested || supportUpdateRequested;
  // The model call happens outside the transaction; the transaction reuses the reply only if the activity state it was written for still holds.
  const greetingActiveWorkflow = conversationSupportHold || (commerceEnabled && Boolean(existingSession && hasActiveGreetingWorkflow(existingSession, readChatMetadata(existingSession))));
  // An idle shop owner gets the shop summary instead of a greeting line, so the model is not asked.
  const shopGreeted = pureGreetingRequested && existingSession?.roleContext === "seller" && !greetingActiveWorkflow
    && Boolean(sender && await sellerWorkspace(db, sender.id));
  const preparedGreeting = pureGreetingRequested && !shopGreeted && !input.lateEvent && conversationPlanner.greet
    ? await prepareModelGreeting(conversationPlanner.greet, {
        body: event.body ?? "",
        now,
        firstContact: !existingSession,
        activeWorkflow: greetingActiveWorkflow,
      })
    : undefined;
  // Only a tap on a control this chat was sent counts; the same id typed or forwarded does not.
  const savedRequestControl = boundChoice.kind === "matched" && boundChoice.tapped && event.messageType === "interactive"
    && event.body?.startsWith("saved-request:") ? event.body : undefined;
  const savedRequestPrompt = event.messageType === "text" && !event.forwarded && existingSession
    ? activeConversationMetadata(readChatMetadata(existingSession), existingSession.lastMessageAt, now).savedRequestPrompt : undefined;
  const storedSale = existingSession && readChatMetadata(existingSession).saleCancel;
  const saleButton = storedSale?.draft && storedSale.expiresAt > Date.parse(now) && !event.forwarded && (saleAction(event, storedSale, now)
    || (event.messageType === "interactive" ? storedSale.id === event.body : event.messageType === "text" && CANCEL_LISTING.test(event.body?.trim() ?? "")));
  // “Which product do you mean?” comes before any checkout, so an open sale’s own buttons and labels still work there.
  // An unfinished shop, listing or return step still holds them.
  const choosingProduct = Boolean(saleButton) && existingSession?.state === "buyer_selection_required"
    && !awaitsTypedStepAnswer({ ...existingSession, state: "identified" }, readChatMetadata(existingSession), now);
  const navigationAllowed = commerceEnabled && !event.referredProduct && !event.flowResponse && !event.catalogOrder && !event.location
    && !input.lateEvent && !conversationSupportHold && !lexicalSupportRequested && !explicitSupportInteraction
    && !notificationControl && !savedIntentChoice && !hasSensitiveIdentityEvent(event)
    && (!existingUserIdentity || existingUserIdentity.identity_state === "active")
    && existingSession?.state !== "buyer_order_payment_pending"
    && (!existingSession || savedRequestPrompt || choosingProduct || !awaitsTypedStepAnswer(existingSession, readChatMetadata(existingSession), now));
  const command = commerceEnabled && !conversationSupportHold && event.messageType === "text"
    && !event.forwarded && event.channelRoute?.enabled && event.channelRoute.domain === "commerce"
    && (!existingUserIdentity || existingUserIdentity.identity_state === "active") ? parseNotificationCommand(event.body) : undefined;
  const stop = !input.lateEvent && (command?.kind === "stop_all" || command?.kind === "stop_purpose" || command?.kind === "stop_marketing") ? command : undefined;
  const canNavigate = navigationAllowed && !event.forwarded;
  const clarifyCancel = canNavigate && event.messageType === "text" && /^i no want again[.!?]*$/i.test(event.body?.trim() ?? "");
  const channel = event.channelRoute;
  const eligibleRoute = navigationAllowed && channel?.enabled && channel.domain === "commerce" && channel.channel === "whatsapp"
    && ["local", "test", "staging"].includes(channel.environment);
  const personalRoute = eligibleRoute && !event.forwarded;
  const siteMatches = personalRoute && input.interestSite && channel.tenantId === input.interestSite.tenantId
    && channel.routeId === input.interestSite.routeId;
  const interestTurn = siteMatches && itemInterestIntent(event);
  const asksForItemNear = personalRoute && event.messageType === "text" && /^i fit get am (?:in|around|near) .+[?!.]*$/i.test(event.body?.trim() ?? "");
  const deliveryTurn = personalRoute && input.savedRequestsEnabled && itemDeliveryIntent(event) && (event.messageType === "text"
    || (boundChoice.kind === "matched" && boundChoice.tapped));
  const privateRouteEnabled = Boolean(eligibleRoute && input.privateTurnsEnabled
    && privateRouteAllowed(channel, event.fromPhoneNumber, input.stagingCommerceEnv));
  const privateEnabled = privateRouteEnabled && !event.forwarded;
  const privateTenant = privateEnabled && channel && await isCanonicalParticipantTenant(db, channel.tenantId);
  const homesHere = privateTenant && (channel.environment === "staging"
    ? verifiedPrivateHomesRoute(input.privateHomesRoute, channel)?.homesTenantId : input.homesBrowseTenantId);
  // In a private chat the planner reads these messages. Elsewhere one fixed answer explains what Neo can do about homes.
  const homesSearch = canNavigate && !privateTenant && event.messageType === "text" && isHousingSearch(event.body);
  if (privateTenant) chatCapabilities.unshift({ id: "reminders", summary: "Save, change or cancel reminders. WhatsApp delivery is not guaranteed." });
  if (homesHere) chatCapabilities.unshift({ id: "apartment_search", summary: "Search for apartments by area and budget" });
  // What is known before planning about whether the assistant may answer this turn. The plan can still give it to someone else.
  const assistantMayAnswer = Boolean(input.assistantToolsEnabled && conversationPlanner.assist) && event.messageType === "text" && !event.forwarded && !input.lateEvent
    && (!existingUserIdentity || existingUserIdentity.identity_state === "active") && !conversationSupportHold && !hasSensitiveIdentityEvent(event)
    && !pureGreetingRequested && !isGeneralHelpRequest(event.body) && !asksAboutWebAccess(event.body ?? "")
    && (!commerceEnabled || (leavesWorkflowsAlone(existingSession, event.body, now) && !(existingSession && (buyerPendingConversationAction(event.body ?? "", existingSession)
      || awaitsTypedStepAnswer(existingSession, activeConversationMetadata(readChatMetadata(existingSession), existingSession.lastMessageAt, now), now)))));
  // Code answers this one whatever the plan says, so the planner isn't told about a photo.
  const privacyDeletionStatusRequested = isPrivacyDeletionStatusRequest(event.body, existingSession?.state);
  const ownPhoto = assistantMayAnswer && !privacyDeletionStatusRequested && privateEnabled && channel && sender && existingSession?.userId === sender.id && provider.downloadMedia
    ? recentPhoto(readChatMetadata(existingSession).pendingItemPhoto, { userId: sender.id, tenantId: channel.tenantId, routeId: channel.routeId }, now) : undefined;
  const offered = capabilitiesForTurn({
    commerceEnabled, ownsShop,
    isCreator: Boolean(sender && await creatorForUser(db, sender.id)),
    privateTurns: Boolean(privateTenant),
    // Without a rental catalogue on this number the planner still tells these requests apart, and Neo says that it cannot check.
    homes: Boolean(privateTenant),
    canCheckout: checkoutOpen,
    canReorder: chatCapabilities.some((capability) => capability.id === "reorder"),
    savedItems: Boolean(input.retentionSavedIntentsEnabled),
    shopAttention: Boolean(input.retentionSellerAttentionEnabled),
    paymentPending: existingSession?.state === "buyer_order_payment_pending",
    // `shown_photo` is switched off (#953): only a photo button or a short request such as “shoes like this on Jumia” uses an earlier photo.
    shownPhoto: false,
  });
  // A shop command typed or tapped by name needs no model. The handler checks ownership and refuses everyone else.
  const shopCommand = commerceEnabled && !event.forwarded && (event.messageType === "text" || event.messageType === "interactive")
    ? shopCommandIntent(event.body) ?? (ownsShop && merchantSystemSellerReadRequest
      ? merchantSystemSellerReadRequest.kind === "inventory" ? "product_creation" as const : "seller_orders" as const : undefined) : undefined;
  const plannerInput: ConversationPlannerInput = {
    body: event.body,
    messageType: event.messageType,
    // What someone is on record is not what they are doing now: a shop owner who is just talking has no seller task open.
    session: !commerceEnabled || !planningSession ? undefined
      : chatIntentValue(planningSession.currentIntent) && planningSession.currentIntent !== "unknown" ? planningSession
      : { ...planningSession, roleContext: "unknown" },
    capabilities: chatCapabilities.map((capability) => capability.summary),
    commerceEnabled,
    offered,
  };
  // Read just before a plan is asked for, and once in a turn. Most fixed answers never need it.
  let openItems: ReturnType<typeof openItemsFor> | undefined;
  let history: ReturnType<typeof readConversationHistory> | undefined;
  const readHistory = () => history ??= existingSession
    ? readConversationHistory(db, existingSession.id, event.fromPhoneNumber, now).catch(() => undefined)
    : Promise.resolve(undefined);
  // Read once, and only for a planner that can point at a record. Each holds for this turn alone.
  let savedRecords: SavedRecords | undefined;
  let savedRecordScope: TurnContinuityScope | undefined;
  let savedRecordsRead = false;
  const readSavedRecords = async () => {
    if (savedRecordsRead) return savedRecords;
    savedRecordsRead = true;
    const route = event.channelRoute, phone = canonicalParticipantPhoneKeyOf(event.fromPhoneNumber);
    if (!conversationPlanner.usesSavedRecords || !privateEnabled || !route || !phone || !existingSession || !personalRoute
        || event.messageType !== "text" || event.forwarded || !canStartPrivateTurn || input.lateEvent || conversationSupportHold
        // A step waiting for typed words keeps them, so the planner is not offered anything else to do with them.
        || existingSession.state === "buyer_order_payment_pending"
        || awaitsTypedStepAnswer(existingSession, readChatMetadata(existingSession), now)) return;
    const context = canonicalEntryFromVerifiedRoute(route, phone, input.inboxEvent?.id);
    if (!context) return;
    savedRecordScope = { context, chatSessionId: existingSession.id, actorUserId: existingSession.userId ?? undefined,
      homesTenantId: homesHere || undefined, now, state: readChatMetadata(existingSession).turnContinuity };
    const kinds = ["home_search", "reminder", "listing", ...(input.savedRequestsEnabled ? ["item_request" as const] : [])] as const;
    return savedRecords = await loadSavedRecords(db, savedRecordScope!, kinds);
  };
  let listedRecords: TurnContinuityScope | undefined;
  let openedRecord: { scope: TurnContinuityScope; target: NonNullable<Parameters<typeof recordTurnOutcome>[2]["target"]> } | undefined;
  const inputForPlan = async () => {
    if (existingSession) plannerInput.neoAsked = await askedBecauseUnclear(db, existingSession.id, now);
    if (privateEnabled && homesHere) plannerInput.openItems = await (openItems ??= openItemsFor(db, event, now, homesHere, { sessionId: existingSession?.id, inboundEventId: input.inboxEvent?.id }));
    const saved = await readSavedRecords();
    // Earlier lines name records, so they are sent only on a turn that may read records.
    const memory = savedRecordScope && existingSession ? rememberedTurns(readChatMetadata(existingSession), now) : undefined;
    // Keep history and records off the shared input recorded for replay.
    return conversationPlanner.usesRecentHistory ? { ...plannerInput, recent: nativeRecent(await readHistory()),
      ...(saved && { savedRecords: saved.records }), ...(memory && { earlierTurns: memory.lines, lastRecord: memory.last }) } : plannerInput;
  };
  const activityTurn = personalRoute && (input.savedRequestsEnabled || privateEnabled) && activityIntent(event, privateEnabled);
  const sale = canNavigate && existingSession
    ? activeConversationMetadata(readChatMetadata(existingSession), existingSession.lastMessageAt, now) : undefined;
  const saleControl = event.body?.startsWith("sale:");
  const currentSale = sale?.saleCancel;
  const draftTap = privateEnabled && saleAction(event, currentSale, now);
  const saleAsked = sale?.personalSalePrompt === "private";
  const saleOpen = Boolean(currentSale && currentSale.expiresAt > Date.parse(now));
  const saleTap = saleControl && event.messageType === "interactive" && saleOpen && currentSale?.id === event.body;
  const saleDraftOpen = saleOpen && Boolean(currentSale?.draft);
  const bareCancel = event.messageType === "text" && /^cancel[.?!]*$/i.test(event.body?.trim() ?? "");
  // A bare “cancel” is about the sale while nothing else has been started, or when a reminder review waits too: then Neo asks which.
  const cancelSale = saleTap || (event.messageType === "text" && (saleAsked || saleDraftOpen) && CANCEL_LISTING.test(event.body?.trim() ?? ""))
    || (bareCancel && (saleAsked || (saleDraftOpen && (!currentSale?.paused || Boolean(privateEnabled && channel && existingSession?.userId
      && await reminderReviewCancel(db, { tenantId: channel.tenantId, routeId: channel.routeId, userId: existingSession.userId, now }))))));
  const canRoutePrivateTurn = personalRoute && !activityTurn && !command && !interestTurn && !deliveryTurn
    && !activeShopNameChange && !requestedPostPurchaseOperation && !savedRequestControl
    && categoryResolution.kind === "none" && boundChoice.kind === "none";
  // While another step waits for an answer, a form or a payment, a current sale button does not act. Text belongs to a step
  // that takes typed answers, but the offers form takes none, so there a button’s exact label waits as well.
  const heldSale = existingSession && saleButton && !choosingProduct && (existingSession.state === "buyer_checkout_discovery_flow_pending"
    || (event.messageType === "interactive" && (existingSession.state === "buyer_order_payment_pending" || awaitsTypedStepAnswer(existingSession, readChatMetadata(existingSession), now))));
  const listingControl = event.body?.trim().startsWith("listing:");
  const listingTurn = { now, previous: privateTenant ? sale?.listingPrice : undefined, next: undefined as ChatMetadata["listingPrice"] };
  const ownListing = canRoutePrivateTurn && privateEnabled && ownListingIntent(event, listingTurn.previous);
  // Retired controls must never answer the next question in another workflow.
  if (commerceEnabled && ((listingControl && !ownListing) || heldSale || (saleControl && !saleTap && !draftTap) || (!activityTurn && event.messageType === "interactive" && event.body?.startsWith("activity:")))) {
    return answerTapWithoutTurn(db, {
      event: { ...event, body: heldSale || saleControl || listingControl ? "An earlier listing option" : "An earlier activity option" }, provider, now, routeConversationIdentity,
      inboxEvent: input.lateEvent ? undefined : input.inboxEvent,
      respond: async (tx, session) => conversationSupportHold || input.lateEvent
        ? { supersedes: false }
        : heldSale ? sendSaleHeldReply(tx, session, provider, now)
        : sendOutOfDateReply(tx, session, provider, STALE_CHOICE_REPLY, now),
    });
  }
  // A size tap cannot answer another workflow or supersede its pending reply.
  if (commerceEnabled && existingSession && event.messageType === "interactive" && /^shop:(?:size|item):/.test(event.body ?? "")
      && (!canRoutePrivateTurn || savedRequestPrompt || !leavesWorkflowsAlone(existingSession, undefined, now))) {
    return answerTapWithoutTurn(db, {
      event: { ...event, body: "An earlier size option" }, provider, now, routeConversationIdentity,
      respond: async () => ({ supersedes: false }),
    });
  }
  const canStartPrivateTurn = canRoutePrivateTurn && privateEnabled;
  const privateTurnOptions = { ...input, focus: existingSession && { sessionId: existingSession.id, current: sale?.commerceState?.focus } };
  // `navigationAllowed` already keeps support, late and withheld messages out.
  const plannerMayRead = Boolean(privateTenant) && canStartPrivateTurn && event.messageType === "text";
  const ordinaryPrivateTurn = async (turn: WhatsAppInboundWebhookEvent) => {
    const exact = await preparePrivateTurn(db, turn, now, privateTurnOptions);
    if (exact || turn.body === event.body || !plannerMayRead) return exact;
    // What a message asks for besides a reply preference gets its own reading.
    try {
      const plan = withinCapabilities(await conversationPlanner.plan({ ...await inputForPlan(), body: turn.body }), offered), purpose = homePurpose(plan, plannerInput.openItems);
      return purpose && await preparePrivateTurn(db, turn, now, privateTurnOptions, purpose, homeWanted(plan));
    } catch { return; }
  };
  let privateTurn = canStartPrivateTurn && !cancelSale && !ownListing
    ? await preparePreferenceTurn(event, now, input.inboxEvent?.id, ordinaryPrivateTurn) ?? await ordinaryPrivateTurn(event) : undefined;
  // Read only when a model is about to write a reply.
  const replyPreferences = async () => privateTenant ? await replyPreferencesFor(db, event, now) : undefined;
  if (ownListing && channel) {
    const entry = await input.ownerEntry?.(channel);
    privateTurn = async (tx, userId) => {
      const reply = entry && await listingView(tx, event, userId, entry, listingTurn);
      return reply ? presentPrivateReply("listing", reply) : { messageType: "text", body: "I couldn’t open your listings. Please try again later." };
    };
  }
  // The planner reads a message that may be about a home before any word rule can take it, and the turn uses that reading.
  // The words below only decide who reads first. They never decide what the person means.
  const mentionsHome = MENTIONS_HOME.test(event.body ?? "");
  const readsFirst = plannerMayRead && !privateTurn && !cancelSale && !pureGreetingRequested && !shopCommand && !supportContinueRequested
    && !returnLaterContinueRequested && !returnLaterCloseRequested && !savedIntentChoice && !notificationControl && !privacyDeletionStatusRequested
    && (mentionsHome || (!savedRequestPrompt && !saleOpen && !saleAsked && Boolean((await inputForPlan()).openItems?.length)));
  const firstReadingStartedAt = performance.now();
  const firstReading = readsFirst ? (async () => conversationPlanner.plan(await inputForPlan()))() : undefined;
  // When the planner failed or could not tell, a sale or saved request in the message keeps its own handling, as without a home word.
  const firstPlan = await firstReading?.then(proposed => withinCapabilities(proposed, offered), () => undefined);
  const aboutHome = Boolean(firstPlan && !firstPlan.unclear && homePurpose(firstPlan, plannerInput.openItems));
  const firstReadingMs = firstReading ? elapsedMilliseconds(firstReadingStartedAt) : 0;
  const savedRequestsOpen = Boolean(input.savedRequestsEnabled) && commerceEnabled && !input.lateEvent && !conversationSupportHold
    && !lexicalSupportRequested && !explicitSupportInteraction && !notificationControl && !hasSensitiveIdentityEvent(event)
    && (!existingUserIdentity || existingUserIdentity.identity_state === "active");
  const offeredSearch = canStartPrivateTurn && !privateTurn && !aboutHome && savedRequestsOpen && !savedRequestPrompt
    && event.messageType === "text" && isWatchRequest(event.body ?? "") && existingSession && routeConversationIdentity
    ? await previousPriceSearch(db, existingSession, event, now) : undefined;
  const linked = !offeredSearch && canStartPrivateTurn && !privateTurn && !aboutHome && savedRequestsOpen && !savedRequestPrompt
    && event.messageType === "text" && !event.forwarded && asksToWatchPrice(event.body) && existingSession
    ? await linkedSearch(db, existingSession, event, now) : undefined;
  const priceSearch: { id: string; query: string; words?: string; item?: boolean } | undefined = offeredSearch
    ?? (linked?.product ? { id: randomUUID(), query: linked.product, item: true } : undefined);
  // A shopping search with no product on record: ask rather than guess which one.
  if (linked && !linked.product) {
    privateTurn = async () => presentPrivateReply("shopping", {
      body: "I can’t watch the price on that page or send a price alert. Which item should I save a request for? It covers Neo "
        + "listings only. Send it like this: Save request: iPhone 13, 128GB, used, Tanke only, under ₦370,000",
    });
  }
  // A watch on one selected Neo variant: asked for by text, agreed and stopped only by tapping what Neo sent.
  const priceWatchTap = boundChoice.kind === "matched" && boundChoice.tapped && event.messageType === "interactive"
    && isPriceWatchControl(event.body ?? "") ? event.body! : undefined;
  // After a web search answer the ask is about that search, not an item selected earlier.
  const priceWatchAsked = Boolean(input.priceAlertsAvailable) && !privateTurn && !aboutHome && !linked && event.messageType === "text" && asksForPriceWatch(event.body);
  if ((priceWatchAsked || priceWatchTap) && commerceEnabled && existingSession?.userId && !event.forwarded
      && !input.lateEvent && !conversationSupportHold && !savedRequestPrompt && await db.queryOne(
        "SELECT 1 FROM users WHERE id = $1 AND phone_number = $2 AND identity_state = 'active'",
        [existingSession.userId, event.fromPhoneNumber])) {
    const discovery = activeConversationMetadata(readChatMetadata(existingSession), existingSession.lastMessageAt, now).buyerDiscovery;
    const variantId = discovery?.selectedVariantId
      ?? (discovery?.recommendations?.length === 1 ? discovery.recommendations[0]!.variantId : undefined);
    const offered = priceWatchAsked && variantId ? await offerPriceWatch(db, variantId, formatNaira) : undefined;
    if (offered || priceWatchTap) privateTurn = async (tx, userId) => {
      if (userId !== existingSession.userId) return expiredPrivateReply("shopping");
      const reply = offered ?? await handlePriceWatchTap(tx, userId, priceWatchTap!, Boolean(input.priceAlertsAvailable), formatNaira);
      return reply.buttons.length
        ? { messageType: "interactive", body: reply.body, interactive: { type: "button", body: reply.body, buttons: reply.buttons } }
        : { messageType: "text", body: reply.body };
    };
  }
  let shopKeepsPhoto = false;
  if (!priceSearch && canStartPrivateTurn && !privateTurn && !aboutHome && existingSession?.userId && !savedRequestPrompt && outsideShopIntent(event)
      && leavesWorkflowsAlone(existingSession, undefined, now)
      && !parseBuyerProductReference(event.body) && !parseBuyerGoalTerminalRequest(event.body)
      && !parseBuyerWorkflowReference(event.body) && !parseSellerWorkflowReference(event.body)) {
    const shop = await outsideShopTurn(db, event, { userId: existingSession.userId, chatSessionId: existingSession.id }, now);
    shopKeepsPhoto = Boolean(shop?.photoLinked);
    if (shop) privateTurn = async (_tx, userId) => userId === existingSession.userId
      ? presentPrivateReply("shopping", shop) : expiredPrivateReply("shopping");
  }
  // A price follow-up without a usable search must not fall through to a purchase lookup.
  // A forward may receive a refusal, but must never enter a private lookup. Keep any open draft intact.
  const forwardedPrice = event.forwarded && privateRouteEnabled;
  // In a draft, “Watch, Casio, price under …” lists item details. Let the draft validate them.
  const watchDetails = savedRequestPrompt && /^watch\s*[,;][^,;]+[,;]\s*price\b/i.test(event.body?.trim() ?? "");
  if (!priceSearch && !privateTurn && !aboutHome && !watchDetails && (canStartPrivateTurn || forwardedPrice)
      && event.messageType === "text" && isWatchRequest(event.body ?? "")) {
    privateTurn = async () => presentPrivateReply("shopping", {
      body: savedRequestPrompt
        ? "I can’t track that price. No alert was set. You can still send the missing details for your request."
        : "I can’t track that price. Nothing was saved and no alert was set.",
    });
  }
  // An old tap must not become a catalogue query when private shopping is switched off.
  if (canRoutePrivateTurn && !privateTurn && event.messageType === "interactive" && event.body?.startsWith("shop:")) {
    privateTurn = async () => expiredPrivateReply("shopping");
  }
  const clarifyItem = asksForItemNear && !aboutHome;
  let navigation = Boolean(privateTurn) || activityTurn || stop || clarifyCancel || clarifyItem || homesSearch || interestTurn || deliveryTurn;
  const want = siteMatches && !navigation && !aboutHome && event.messageType === "text" && input.savedRequestsEnabled
    && input.publicItemLink && event.body ? buyerWant(event.body) : undefined;
  // Leave ordinary catalogue searches with the shop when it has the requested product.
  const itemSearch = want && !want.unsupported.length && (want.notify || want.around || want.requirements.storageGb
    || (want.requirements.priceCeiling && !await buyerMessageMatchesCatalogue(db, want.requirements.product))) ? want : undefined;
  const listingIntent = personalListingIntent(event.body, Boolean(personalRoute && input.savedRequestsEnabled));
  const followSale = privateEnabled && !listingIntent && !navigation && !aboutHome && !isWithheldMessage(event.body) && saleFollowUp(event, currentSale, now, saleAsked);
  // A sale turn is never a detail of a saved request, and leaves that request waiting for its own answer.
  const saleTurn = Boolean(followSale || cancelSale);
  const savedRequestTurn = {
    offer: priceSearch,
    alertsAvailable: Boolean(input.itemAlertsAvailable),
    body: event.body,
    controlId: savedRequestControl,
    forwarded: Boolean(event.forwarded),
    // Commands that belong to another part of Neo are never read as an answer to the prompt.
    prompt: savedRequestPrompt && !itemSearch && !pureGreetingRequested && !requestedPostPurchaseOperation && !categoryBrowseRequested
      && !sellerEntryRequested && !sellerHandoffRequested && !checkoutRetryRequested && !buyerItemTrackingRequested
      && !listingIntent && !leavesSavedRequestPrompt(event.body) ? savedRequestPrompt : undefined,
  };
  // A saved request turn is answered by code alone. The planner may have read the message first, to tell a home from a product (owner's decision, 2 January 2027).
  const savedRequestOwned = !navigation && !aboutHome && !saleTurn && Boolean(input.savedRequestsEnabled) && commerceEnabled && !savedIntentChoice
    && Boolean(savedRequestIntent(savedRequestTurn));
  const savedRequest = savedRequestsOpen && savedRequestOwned;
  const photoChoice = privateEnabled && boundChoice.kind === "matched" && boundChoice.reply.startsWith("photo:")
    ? boundChoice.reply.slice("photo:".length) : undefined;
  let privateReply = followSale ? { body: draftTap === "save"
    ? "I couldn’t save this draft because sign-in is unavailable. Please try again later."
    : "I couldn’t open this draft. Please try again later." }
    : cancelSale ? { body: "I’ve closed this prompt. Nothing was listed." }
    : !navigation && !aboutHome && commerceEnabled && !input.lateEvent && !conversationSupportHold && !savedRequest
    && !lexicalSupportRequested && !explicitSupportInteraction && !notificationControl && !savedIntentChoice
    && (!existingUserIdentity || existingUserIdentity.identity_state === "active")
    ? await personalSaleGuidance(db, photoChoice ? { ...event, messageType: "text", body: photoChoice } : event,
        existingSession, now, listingIntent, input.ownerEntry) : undefined;
  const startSale = privateEnabled && privateReply?.prompt === "private" && event.messageType === "text"
    && (listingIntent === "sell" ? saleFields(event.body ?? "")
      : sale?.personalSalePrompt === "private" && !currentSale?.draft && saleDescription(event.body ?? ""));
  // An item is open in this chat. Unless this starts another one, sending the person to the site would replace it and lose what they entered.
  if (saleDraftOpen && privateReply?.prompt === "private" && !startSale) privateReply = undefined;
  const draftEntry = channel && (startSale || followSale || (cancelSale && currentSale?.draft && privateEnabled))
    ? await input.ownerEntry?.(channel) : undefined;
  // “Find similar” searches from the photo alone, so a linked answer names no product.
  let photoSearched = false;
  if (photoChoice === "Find similar" || photoChoice === "Identify item") {
    const pending = existingSession && readChatMetadata(existingSession).pendingItemPhoto;
    const allowed = pending && channel && pending.tenantId === channel.tenantId && pending.routeId === channel.routeId
      && pending.userId === existingSession.userId && pending.userId === existingUserIdentity?.id
      && pending.expiresAt > Date.parse(now) && input.assistantToolsEnabled && conversationPlanner.assist;
    const image = allowed ? await downloadPhoto(provider, { id: pending.mediaId, kind: "image" }) : undefined;
    const answer = image && conversationPlanner.assist && await answerWithAssistant(db, conversationPlanner.assist, {
      event: { ...event, body: photoChoice }, commerceEnabled, now, replyPreferences: await replyPreferences(), chatSessionId: existingSession?.id, image,
      webLookupProvider: photoChoice === "Find similar" && webLookupLive ? input.webLookupProvider : undefined,
    });
    privateReply = { body: answer?.reply ?? "I can’t read that photo now. Send it again with your question." };
    photoSearched = photoChoice === "Find similar" && Boolean(answer && answer.sourceUrls.length);
  }
  let plannerRecovery: { planner: string } | undefined;
  let planned: ConversationPlan;
  let proposedIntent: ChatIntent | undefined;
  const plannerStartedAt = performance.now();
  if (lexicalSupportRequested || explicitSupportInteraction || (conversationSupportHold && !pureGreetingRequested)) {
    planned = groundHumanSupportEscalationPlan(pausedSupportPlan(planningSession), Boolean(existingSupportCase));
  } else if (navigation || itemSearch || savedRequestOwned || privateReply || pureGreetingRequested || supportContinueRequested || returnLaterContinueRequested || returnLaterCloseRequested || savedIntentChoice || notificationControl || returnIssueMenuRequested || returnIssueChoice) {
    planned = groundGreetingPlan(planningSession);
  } else if (firstPlan && aboutHome) {
    planned = firstPlan;
  } else if (sellerForwardedMetaReference) {
    planned = groundSellerEntryPlan();
  } else if (sellerForwardedMessage) {
    planned = groundForwardedSellerProductPlan();
  } else if (categoryBrowseRequested) {
    planned = groundCategoryBrowsePlan(planningSession);
  } else if (sellerEntryRequested || sellerHandoffRequested) {
    planned = groundSellerEntryPlan();
  } else if (activeShopNameChange || event.catalogOrder) {
    planned = activeShopNameChange ? groundSellerEntryPlan() : groundGreetingPlan(planningSession);
  } else if (selectedCategory) {
    planned = groundSelectedCategoryPlan(selectedCategory, event.body ?? "");
  } else if (checkoutRetryRequested || checkoutEditActionId) {
    planned = groundCheckoutRetryPlan();
  } else if (shopCommand) {
    planned = { ...groundGreetingPlan(undefined), intent: shopCommand, roleContext: "seller", needsClarification: false, clarificationQuestion: "",
      intents: [{ type: "seller_action", confidence: 1 }], conversationalAct: "none", reason: "A shop command used by name" };
  } else {
    try {
      // One reading per message.
      const proposed = await (firstReading ?? conversationPlanner.plan(await inputForPlan()));
      proposedIntent = proposed.intent;
      // Owning a shop is not asking about it. A shop read the planner did not spell out is ordinary conversation too.
      const within = withinCapabilities(proposed, offered);
      planned = shopReadExplained(within, event.body, existingSession, ownsShop, now) ? within
        : withinCapabilities(proposed, offered.filter((id) => id !== "shop" && id !== "shop_attention" && id !== "creator_payouts" && id !== "sell_item"));
      // An order number names a record. Talk about it is answered from that record, or with a plain refusal, never from a product search.
      const numbered = commerceEnabled && !event.forwarded && event.messageType === "text"
        && (planned.intent === "buyer_discovery" || (planned.intent === "unknown"
          && (planned.purpose === "unproven_payment" || ((planned.purpose ?? "answer") === "answer" && planned.conversationalAct !== "closing")) && !planned.semanticDelta))
        ? orderNumberFromTrackingRequest(event.body) : undefined;
      if (numbered) {
        const shop = ownsShop && sender ? await merchantForOwner(db, sender.id) : undefined;
        const sold = shop && (await getOrderByNumber(db, numbered))?.merchantId === shop.id;
        planned = { ...planned, intent: sold ? "seller_orders" : "order_tracking", roleContext: sold ? "seller" : "buyer",
          conversationalAct: "none", needsClarification: false, clarificationQuestion: "", intents: [{ type: sold ? "read_seller_orders" : "track_order", confidence: 1 }],
          action: "none", selectionIndex: 0, requiredTools: [], extractedEntities: {}, proposedStateChanges: [], semanticDelta: undefined, purpose: undefined };
      }
    } catch (error) {
      plannerRecovery = { planner: conversationPlanner.name };
      planned = plannerFailureRecoveryPlan(planningSession);
    }
  }
  const plannerLatencyMs = firstReadingMs + elapsedMilliseconds(plannerStartedAt);
  const semanticSupportRequested = !existingSupportCase && isValidatedHumanSupportEscalationPlan(planned);
  const supportRequested = lexicalSupportRequested || semanticSupportRequested || explicitSupportInteraction;
  const pendingOrderConfirmation = commerceEnabled ? parsePendingActionConfirmation(event.body) : undefined;
  const pendingGroupDealConfirmation = commerceEnabled ? parsePendingGroupDealParticipationConfirmation(event.body) : undefined;
  const pendingOrderRemedyConfirmation = commerceEnabled ? parsePendingOrderRemedyConfirmation(event.body) : undefined;
  const pendingPrivacyDeletionConfirmation = parsePendingPrivacyDeletionConfirmation(event.body);
  const pendingPrivacyDeletionCancellation = parsePendingPrivacyDeletionCancellation(event.body);
  // “My landlord won’t refund my deposit” in a request for a home is not about an order. A plan that is about an order too keeps the rule.
  const homePlanned = !planned.unclear && Boolean(homePurpose(planned, plannerInput.openItems))
    && ![decisionIntentForPlan(planned), ...(planned.intents ?? []).map(({ type }) => type)].some(type => TURN_CAPABILITIES.orders.decisions?.includes(type));
  const requestedOrderRemedy = commerceEnabled && !homePlanned ? buyerOrderRemedyRequest(event.body) : undefined;
  const nativePaymentReceipt = commerceEnabled && existingSession?.state === "buyer_order_payment_pending" && Boolean(event.media) && (event.messageType === "image" || event.messageType === "document");
  const nativeCheckoutLocation = commerceEnabled && existingSession?.state === "buyer_order_address_pending" && event.messageType === "location" && Boolean(event.location);
  const activeBuyerReturn = commerceEnabled && existingSession
    ? activeConversationMetadata(readChatMetadata(existingSession), existingSession.lastMessageAt, now).buyerReturn
    : undefined;
  const nativeReturnContinuation = Boolean(activeBuyerReturn && activeBuyerReturn.step !== "submitted");
  const nativeReturnEvidenceSubmission = Boolean(
    activeBuyerReturn?.step === "evidence"
      && event.media
      && (event.messageType === "image" || event.messageType === "document"),
  );
  const trackedReviewOrder = commerceEnabled && existingSession && ratingFromReview(event.body)
    ? orderNumberFromTrackingRequest(event.body) ?? readChatMetadata(existingSession).orderTracking?.orderNumber
    : undefined;
  let plan = !commerceEnabled
    ? planned
    : nativePaymentReceipt || nativeCheckoutLocation
    ? groundBuyerPaymentMethodPlan(planned)
    : checkoutEditActionId
      ? groundBuyerCheckoutActionPlan(planned, "cart")
    : pendingOrderConfirmation
    ? groundBuyerCheckoutActionPlan(planned, "confirm")
    : pendingGroupDealConfirmation
      ? groundGroupDealParticipationActionPlan(planned)
      : pendingOrderRemedyConfirmation
        ? groundBuyerPostPurchaseActionPlan(planned, pendingOrderRemedyConfirmation.actionType, true)
        : requestedOrderRemedy
          ? groundBuyerPostPurchaseActionPlan(planned, requestedOrderRemedy, false)
          : trackedReviewOrder
            ? groundBuyerPostPurchaseActionPlan(planned, "create_review", true)
      : isBuyerCheckoutFlowKey(event.flowResponse?.flow_type)
        ? groundBuyerCheckoutCompletionPlan(planned)
      : event.catalogOrder
        ? groundBuyerCheckoutActionPlan(planned, "cart")
      : event.flowResponse?.flow_type === "address" && existingSession?.state === "buyer_order_address_pending"
          ? groundBuyerCheckoutActionPlan(planned, "quote")
          : event.flowResponse?.flow_type === "payment_method" && existingSession?.state === "buyer_payment_method_pending"
            ? groundBuyerPaymentMethodPlan(planned)
          : groundConcreteBuyerDiscoveryPlan(planned, event.body);
  const explicitOrderTracking = canStartPrivateTurn && event.messageType === "text" && /^track (?:my )?order[.!?]?$/i.test(event.body?.trim() ?? "");
  // "Where is my money?" is about being paid, even when this person has no payouts to show.
  if (!navigation && !priceSearch && proposedIntent !== "seller_payouts" && (buyerItemTrackingRequested || explicitOrderTracking) && isPlainOrderTrackingRead(event.body)) {
    plan = groundConcreteBuyerDiscoveryPlan({
      ...plan,
      intent: "order_tracking",
      roleContext: "buyer",
      confidence: Math.max(plan.confidence, 1),
      action: "none",
      needsClarification: false,
      clarificationQuestion: "",
    }, event.body);
  }
  if (nativeReturnContinuation) {
    plan = groundConcreteBuyerDiscoveryPlan({
      ...plan,
      intent: "order_tracking",
      roleContext: "buyer",
      confidence: 1,
      action: "none",
      needsClarification: false,
      clarificationQuestion: "",
    }, event.body);
  }
  if (supportRequested || (conversationSupportHold && !pureGreetingRequested)) plan = groundHumanSupportEscalationPlan(plan, Boolean(existingSupportCase));
  if (pendingPrivacyDeletionConfirmation) {
    plan = groundPrivacyDeletionIntakePlan(plan, true);
  } else if (plan.intent === "privacy_request" || pendingPrivacyDeletionCancellation || privacyDeletionStatusRequested) {
    plan = groundPrivacyDeletionReviewPlan(plan);
  }
  if (existingSession?.state === "buyer_order_confirmation_pending" && !pendingOrderConfirmation && isGenericOrWrongActionConfirmation(event.body)) {
    plan = groundBuyerPreActionReadPlan(plan, { includeSavedCart: false });
  }
  const awaitingTypedStep = Boolean(pendingOrderConfirmation || pendingGroupDealConfirmation || pendingOrderRemedyConfirmation || pendingPrivacyDeletionConfirmation || pendingPrivacyDeletionCancellation)
    || activeShopNameChange
    || Boolean(commerceEnabled && existingSession && awaitsTypedStepAnswer(existingSession, activeConversationMetadata(readChatMetadata(existingSession), existingSession.lastMessageAt, now), now));
  // Turns that may be answered or searched outside a workflow. A pending step, choice or protected request never is.
  const openTurn = !pureGreetingRequested
    && !input.lateEvent
    && !supportRequested
    && !conversationSupportHold
    && plan.intent !== "privacy_request"
    && !pendingPrivacyDeletionConfirmation
    && !pendingPrivacyDeletionCancellation
    && !privacyDeletionStatusRequested
    && !isGeneralHelpRequest(event.body)
    && !awaitingTypedStep
    && !Boolean(parsedEvent.flowResponse || event.catalogOrder || event.referredProduct || event.media || event.location)
    && !Boolean(commerceEnabled && existingSession && buyerPendingConversationAction(event.body ?? "", existingSession))
    && !hasSensitiveIdentityEvent(event)
    && !returnLaterContinueRequested
    && !(commerceEnabled && isReturnLaterCancelRequest(event.body))
    && event.messageType === "text";
  // With assistant tools on, the model reads the chat and answers ordinary turns, messages the planner failed on, and
  // shopping requests Neo's catalogue cannot serve: no product named, nothing listed, or another shop asked for.
  const jobTurn = openTurn && !homePlanned && !event.forwarded && event.channelRoute?.domain === "commerce"
    && jobRequest(event.body ?? "");
  // The buyer may append any question or description after naming the seller.
  const sellerContact = openTurn && !homePlanned && !event.forwarded
    && /^(?:(?:please|can you|could you|abeg|help me) )*(?:contact|message|ask|call) (?:the |this |that )?(?:seller|vendor)\b/i.test(event.body?.trim().replace(/\s+/g, " ") ?? "");
  // Only an unclaimed text turn can use this hint. Never pass a predicted action to a writer.
  // With no home open there is none to change or stop, so a plan that says so gets an ordinary answer.
  const home = homePurpose(plan, plannerInput.openItems);
  const purpose = home ?? TURN_PURPOSES.find(value => value === plan.purpose && !HOME_PURPOSES.some(other => other === value));
  // Asked to confirm a payment or order that did not happen: code says no, so no draft, list of abilities or step stands in for it.
  const unprovenPayment = purpose === "unproven_payment" && openTurn && !event.forwarded && !navigation && !itemSearch
    && plan.intent === "unknown" && plan.action === "none" && plan.selectionIndex === 0 && !plan.semanticDelta && !plannerRecovery
    && !savedRequestOwned && !privateReply && !jobTurn && !sellerContact && !explicitOrderTracking;
  if (purpose && purpose !== "answer" && purpose !== "unproven_payment" && openTurn && canStartPrivateTurn && !navigation && !itemSearch
      && (home || (choosesOnlyPurpose(plan) && !savedRequestPrompt))
      && !savedRequestOwned && !privateReply && !jobTurn && !sellerContact && !priceSearch
      && !requestedOrderRemedy && !nativeReturnContinuation && !nativePaymentReceipt && !explicitOrderTracking
      && !plannerRecovery) {
    if (home) privateTurn = await preparePrivateTurn(db, event, now, privateTurnOptions, home, homeWanted(plan));
    privateTurn ??= async () => ({ messageType: "text", body: purpose === "request_reminder"
      ? "What should I remind you about, and when? Nothing was saved."
      : "Which activity do you mean, and what should I change? Nothing was saved." });
    navigation = true;
    plan = { ...groundGreetingPlan(undefined), reason: "Review a requested activity without taking action" };
  }
  // “Don’t save it. What does agreement fee mean?” gets its answer, and the home Neo has open still keeps the wish.
  const wish = home ? undefined : planned.unclear ? firstReading && "no" as const : planned.extractedEntities?.saveHome;
  // A refusal also holds for the next home, when Neo has none open yet. A message about a home that the planner did not understand may hold one, so Neo then asks before it saves.
  const noteWish = wish && plannerMayRead && openTurn && (wish === "no" || plannerInput.openItems?.length)
    ? await preparePrivateTurn(db, event, now, privateTurnOptions, "note_saving", { save: wish, item: planned.openItem, unclear: planned.unclear }) : undefined;
  // No reading, no guess: Neo asks its open question about a home again, or asks for the message again.
  if (plannerRecovery && openTurn && plannerMayRead && !navigation && !itemSearch && !savedRequestOwned && !privateReply && !priceSearch
      && !jobTurn && !sellerContact && !explicitOrderTracking && !requestedOrderRemedy) {
    privateTurn = await preparePrivateTurn(db, event, now, privateTurnOptions, "unread_home", { mentioned: isHomesDemandIntent(event.body ?? "")
      || Boolean(readHomesDetails(event.body ?? "", now)?.namesHome) || (event.body ?? "").split(/[,.;!?\n]|\bbut\b/i).some(part => readHomesDetails(part, now)?.specific) });
    if (privateTurn) {
      navigation = true;
      plan = { ...groundGreetingPlan(undefined), reason: "The planner could not read a message about a home" };
    }
  }
  // A saved record the planner pointed at is shown with its own card. Same guards as a purpose: only an unclaimed turn.
  if (((plan.savedRecord && savedRecords && savedRecordScope) || plan.showSaved) && openTurn && canStartPrivateTurn && !navigation && !itemSearch
      && choosesOnlyPurpose(plan) && !event.forwarded
      && !savedRequestOwned && !privateReply && !jobTurn && !sellerContact && !priceSearch && !savedRequestPrompt
      && !requestedOrderRemedy && !nativeReturnContinuation && !nativePaymentReceipt && !explicitOrderTracking
      && !plannerRecovery) {
    const wanted = plan.showSaved, choice = plan.savedRecord, loaded = savedRecords, scope = savedRecordScope!, route = event.channelRoute!;
    const ownerEntry = channel ? await input.ownerEntry?.(channel) : undefined;
    privateTurn = async (tx, userId, focus) => {
      const phone = canonicalParticipantPhoneKeyOf(event.fromPhoneNumber);
      // A first message has no session yet, and can still ask what Neo keeps.
      if (!phone || (existingSession?.userId && userId !== existingSession.userId)) return expiredPrivateReply("shopping");
      if (!choice && wanted === "reminders") {
        // After the reminders are listed or refused, “that one” no longer means the one opened before.
        if (scope) listedRecords = { ...scope, actorUserId: userId };
        if (await reminderWaiting(tx, { tenantId: route.tenantId, routeId: route.routeId, userId, now })) {
          return { messageType: "text", body: REMINDER_WAITING };
        }
        const list = await taskConversation(tx, { tenantId: route.tenantId, routeId: route.routeId, userId, now,
          context: canonicalEntryFromVerifiedRoute(route, phone, input.inboxEvent?.id)!, eventId: event.eventId, text: "show my reminders" });
        if (list) return presentPrivateReply("reminder", list);
      }
      // The overview is the same read as “show my activity”.
      if (!choice) {
        return presentPrivateReply("activity", await activityView(tx, { ...event, body: "show my activity" }, userId, now, true, homesHere || undefined));
      }
      const shown = await savedRecordReply(tx, { event, scope: { ...scope, actorUserId: userId }, context: scope.context, userId, phone, loaded: loaded!, choice,
        focus, routeBinding: routeConversationIdentity ?? existingSession!.id, ownerEntry, listingTurn, alertsAvailable: Boolean(input.itemAlertsAvailable),
        deliveryAvailableAt: async dueAt => await input.reminderDeliveryAvailable?.(route, phone, dueAt, tx) === true });
      if (shown.listed) listedRecords = { ...scope!, actorUserId: userId };
      if (shown.target) openedRecord = { scope: { ...scope, actorUserId: userId }, target: shown.target };
      return shown.message;
    };
    navigation = true;
    plan = { ...groundGreetingPlan(undefined), reason: "Show a saved record without changing it" };
  } else if (plan.savedRecord || plan.showSaved) {
    // Another part of Neo claimed the turn or a guard refused it: nothing is opened and the message is still answered.
    plan = { ...plan, savedRecord: undefined, showSaved: undefined, conversationalAct: "chat" };
  }
  let decisionTrace = createConversationDecisionTrace(plan, event.body);
  let route = routeFromConversationPlan(
    plan,
  );
  let dialoguePolicyNotice: string | undefined;
  decisionTrace.requiredTools = mergeRequiredConversationTools(decisionTrace.requiredTools, [
    ...(pendingOrderConfirmation ? ["create_order" as const, "initiate_payment" as const] : []),
    ...(pendingGroupDealConfirmation ? ["join_group_deal" as const] : []),
    ...(pendingOrderRemedyConfirmation?.actionType === "cancel_order" || requestedOrderRemedy === "cancel_order" ? ["get_order_status" as const, "cancel_order" as const] : []),
    ...(pendingOrderRemedyConfirmation?.actionType === "request_refund" || requestedOrderRemedy === "request_refund" ? ["get_order_status" as const, "request_refund" as const] : []),
    ...(pendingPrivacyDeletionConfirmation ? ["record_privacy_request" as const] : []),
    ...(nativeReturnContinuation ? ["get_order_status" as const] : []),
    ...(nativeReturnEvidenceSubmission ? ["open_return_case" as const] : []),
  ]);
  decisionTrace.requiresConfirmation = decisionTrace.requiresConfirmation || Boolean(pendingOrderConfirmation) || Boolean(pendingGroupDealConfirmation) || Boolean(pendingOrderRemedyConfirmation) || Boolean(requestedOrderRemedy) || Boolean(pendingPrivacyDeletionConfirmation);
  decisionTrace.confirmationProvided = decisionTrace.confirmationProvided || isExplicitConversationConfirmation(event);
  await lifecycleRecorder.record({
    eventKey: `whatsapp:${event.eventId}:conversation.validated`,
    stage: "policy",
    outcome: "completed",
    occurredAt: now,
    code: "conversation.validated",
    durationMs: plannerLatencyMs,
    metadata: {
      decisionId: decisionTrace.id,
      intent: route.intent,
      roleContext: route.roleContext,
      requiresConfirmation: decisionTrace.requiresConfirmation,
      confirmationProvided: decisionTrace.confirmationProvided,
      plannerRecovery: Boolean(plannerRecovery),
      ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}),
    },
  });

  const noShopReply = "I haven’t opened a shop. Personal listings aren’t available here yet.";
  // A withheld message is answered with a fixed notice and nothing else: Neo never acts on altered text.
  const withheld = event.body === WITHHELD_MESSAGE;
  // Neo does not guess: a typed message the planner could not read gets one question, and nothing else happens.
  // Exact commands, taps, waiting steps, support and protected requests are already decided above and stay as they are.
  const notUnderstood = openTurn && Boolean(planned.unclear) && !navigation && !itemSearch && !explicitOrderTracking;
  const directReply = withheld || notUnderstood || Boolean(navigation || itemSearch) || jobTurn || sellerContact || unprovenPayment || savedRequestOwned || Boolean(privateReply);
  // “Shoes like this on Jumia” means the photo this person sent on this number a little earlier. No planner decides it.
  const shownPhoto = ownPhoto && asksAboutPhoto(event) ? ownPhoto : undefined;
  const assistantTurn = !directReply && openTurn && assistantMayAnswer && conversationPlanner.assist
    && plan.action === "none" && plan.selectionIndex === 0
    && (Boolean(plannerRecovery)
      || (plan.intent === "unknown" && plan.conversationalAct === "chat")
      || (commerceEnabled && plan.intent === "buyer_discovery" && !plan.catalogueOverview
        && (OUTSIDE_SHOP_PATTERN.test(event.body ?? "")
          || Boolean(shownPhoto)
          || !plan.extractedEntities?.productQuery?.trim()
          // With supply comparison on, a named product with nothing listed is its to search for.
          || (!input.supplyComparisonEnabled
            && !(await searchPublishedProducts(db, plan.extractedEntities.productQuery.trim(), 1, now)).length))))
    ? await answerWithAssistant(db, conversationPlanner.assist, {
        event, commerceEnabled, now, replyPreferences: await replyPreferences(),
        chatSessionId: existingSession?.id,
        webLookupProvider: webLookupLive ? input.webLookupProvider : undefined,
        image: shownPhoto ? await downloadPhoto(provider, { id: shownPhoto, kind: "image" }) : undefined,
      })
    : undefined;
  // A photo no step is waiting for is something to talk about. Receipts, return evidence and product photos are not.
  const photoCandidate = !privateReply && input.assistantToolsEnabled && conversationPlanner.assist
    && event.messageType === "image" && event.media && !event.forwarded && !input.lateEvent
    && !supportRequested && !conversationSupportHold && !awaitingTypedStep && !nativePaymentReceipt && !nativeReturnContinuation
    && (!existingUserIdentity || existingUserIdentity.identity_state === "active")
    && !hasSensitiveIdentityEvent(event)
    && plan.action === "none" && plan.selectionIndex === 0 && (plan.intent === "unknown" || plan.intent === "buyer_discovery")
    && (!commerceEnabled || leavesWorkflowsAlone(existingSession, event.body, now));
  // A photo that cannot be read is left to the ordinary reply: a caption answered without it would be a guess.
  const photo = photoCandidate && event.media ? await downloadPhoto(provider, event.media) : undefined;
  const photoTurn = photo && conversationPlanner.assist
    ? await answerWithAssistant(db, conversationPlanner.assist, {
        event, commerceEnabled, now, replyPreferences: await replyPreferences(),
        chatSessionId: existingSession?.id,
        webLookupProvider: webLookupLive ? input.webLookupProvider : undefined,
        image: photo,
      })
    : undefined;
  const answeredTurn = assistantTurn ?? photoTurn;
  const webLookupCandidate = !directReply && !answeredTurn && (!commerceEnabled || plan.intent === "unknown") && openTurn
    ? detectWebLookupRequest({
        body: event.body,
        commerceEnabled,
        webLookupEnabled: webLookupLive,
        forwarded: event.forwarded,
        hasMedia: Boolean(event.media),
      })
    : undefined;
  // Both kinds of reply answer the turn outright, leaving workflow state as it was.
  let preparedWebLookupReply: WebLookupReplyResult | undefined = answeredTurn
    ? { body: answeredTurn.reply, source: "sources", sourceUrls: answeredTurn.sourceUrls, latencyMs: answeredTurn.latencyMs }
    : undefined;
  if (webLookupCandidate) {
    if (existingUserIdentity && existingUserIdentity.identity_state !== "active") {
      preparedWebLookupReply = {
        body: formatWebLookupUnavailableReply("denied"),
        source: "unavailable",
        reason: "denied",
        sourceUrls: [],
      };
    } else {
      // A first message may be a search. Bind the read to its owner before storing any query.
      const lookupOwner = webLookupLive
        ? await findOrCreateWhatsAppUser(db, event.fromPhoneNumber, "assistant", now, event.channelRoute)
        : undefined;
      preparedWebLookupReply = await composeWebLookupReply({
        provider: input.webLookupProvider,
        webLookupEnabled: webLookupLive,
        request: {
          query: webLookupCandidate.query,
          ...(webLookupCandidate.url ? { url: webLookupCandidate.url } : {}),
          ...(lookupOwner ? { participantUserId: lookupOwner.id } : {}),
          ...(existingSession?.id ? { chatSessionId: existingSession.id } : {}),
          messageEventId: event.eventId,
          now,
        },
      });
    }
  }
  // What the planner read this message as, before a looked-up answer stops it changing anything.
  const readAs = plan;
  if (preparedWebLookupReply) {
    plan = { ...plan, intent: "unknown", requiredTools: [], proposedStateChanges: [], semanticDelta: undefined };
    decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
    route = routeFromConversationPlan(plan);
  }

  // A question about Neo or a polite closing is answered as conversation: never a task, a clarification or a menu.
  // Like the greeting, the model writes it before the transaction, and a deterministic reply stands in when it cannot.
  // Explicit task commands that bind to real work are settled inside the transaction, where their handlers decide.
  const conversationalTurn = directReply || preparedWebLookupReply
    ? undefined
    : conversationalReplyKind({
        body: event.body,
        plan,
        awaitingStepAnswer: awaitingTypedStep,
        typedText: event.messageType === "text",
        excluded: pureGreetingRequested
          || Boolean(input.lateEvent)
          || supportRequested
          || conversationSupportHold
          || Boolean(parsedEvent.flowResponse || event.catalogOrder || event.referredProduct || event.media || event.location)
          // "I have paid" while an order awaits payment is that order's action, whichever planner labelled it.
          || Boolean(commerceEnabled && existingSession && buyerPendingConversationAction(event.body ?? "", existingSession))
          // A message carrying an identity number goes to the step that redacts it and says so.
          || hasSensitiveIdentityEvent(event)
          || returnLaterContinueRequested
          || (commerceEnabled && isReturnLaterCancelRequest(event.body)),
      });
  const conversationHistory = conversationalTurn?.kind === "chat" ? await readHistory() : undefined;
  const helpText = event.body?.trim() ?? "";
  const privateHelp = conversationalTurn?.knownHelpPhrase && privateTenant
    && (WHAT_CAN_YOU_DO.test(helpText) || /^(?:help|menu)[!.?]*$/i.test(helpText));
  if (privateHelp && await input.ownerEntry?.(channel)) {
    chatCapabilities.unshift({ id: "personal_listing", summary: "Sign in to list an item you want to sell without opening a shop" });
  }
  const preparedConversationalReply: PreparedConversationalReply | undefined = directReply
    ? { kind: "chat", knownHelpPhrase: false, source: "fallback",
        body: notUnderstood ? await meaningQuestion(conversationPlanner, plan, event.body ?? "", chatCapabilities)
          : privateTurn ? "That option is no longer available. Please ask again."
          : withheld ? "I removed that message because it may have had a password or PIN in it. Please don’t send those here. Send your request again without it."
          : stop ? notificationCommandReply(stop)
          : clarifyCancel ? "Which would you like to cancel? For a saved request, type My requests. For a listing, type My listings. Nothing has changed."
          : clarifyItem ? "Which item do you mean? Send the item name and neighbourhood together so I can check."
          : homesSearch ? await publicHousingSearch(db, personalRoute && input.savedRequestsEnabled ? input.homesBrowseTenantId : undefined, event.body ?? "", now)
          : sellerContact ? "I haven’t contacted anyone. I can’t message a seller on your behalf here."
          : privateReply ? privateReply.body
          : unprovenPayment ? unprovenPaymentReply(chatCapabilities,
            ((await replyPreferences())?.language ?? (/^(?:pcm\b|.*pidgin)/i.test(plan.language) ? "pidgin" : "english")) === "pidgin", existingSession?.state === "buyer_order_payment_pending")
          : "I can’t start a new job search, apply for you or schedule updates here. You can ask “Show my job matches” or “Show my job reports”." }
    : privateHelp
    ? { kind: "about_neo", knownHelpPhrase: true, source: "fallback",
        body: fallbackConversationalReply({ kind: "about_neo", body: helpText, capabilities: chatCapabilities }) }
    : conversationalTurn
    ? await prepareConversationalReply(conversationPlanner, { kind: conversationalTurn.kind, body: event.body ?? "", capabilities: chatCapabilities, history: conversationHistory, replyPreferences: await replyPreferences(), ...(conversationalTurn.alongsideTask ? { alongsideTask: true } : {}) }, conversationalTurn.knownHelpPhrase)
    : undefined;
  // A question asked alongside a shopping request keeps the request: it is searched, then the question is answered.
  if (preparedConversationalReply && !preparedConversationalReply.knownHelpPhrase && !preparedConversationalReply.alongsideTask) {
    // Conversation asks for no tool, state change or goal, whatever the planner proposed alongside it.
    plan = { ...plan, ...(directReply ? { intent: "unknown" as const } : {}), requiredTools: [], proposedStateChanges: [], semanticDelta: undefined };
    decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
    route = routeFromConversationPlan(plan);
  }
  // A question the planner wrote is checked like any model reply, before the transaction so no lock waits on a model.
  // Inside the transaction only this exact checked question or one of Neo's own fixed questions is ever asked. Only a
  // question the shape rules would keep is checked; any other is replaced by a fixed question without a model call.
  const plannedClarificationQuestion = safeClarificationQuestion(plan.clarificationQuestion, plan.intent);
  const plannedClarification: (ClarificationQuestionCheck & { question: string }) | undefined = (!preparedConversationalReply || preparedConversationalReply.alongsideTask)
    && !input.lateEvent
    && conversationPlanNeedsClarification(plan)
    && plannedClarificationQuestion
    && !isCodeWrittenClarificationQuestion(plannedClarificationQuestion, event.body)
    // A web lookup answer or the shopping-is-off reply replaces the question, so there is nothing to check.
    && !preparedWebLookupReply
    && (commerceEnabled || !isCommerceDisabledRequest({ body: event.body, routeIntent: route.intent, hasCommercePayload: Boolean(parsedEvent.flowResponse || event.catalogOrder || event.referredProduct) }))
    ? { question: plannedClarificationQuestion, ...await checkClarificationQuestion(conversationPlanner.checkReply, { body: event.body ?? "", question: plannedClarificationQuestion, capabilities: chatCapabilities, seller: SELLER_INTENTS.has(plan.intent) }) }
    : undefined;

  const turnChoices: TurnChoices = { eventId: event.eventId, sends: 0, messageIds: [] };
  try {
    return await choicesByTurn.run(turnChoices, () => db.transaction(async (transaction) => {
    const duplicate = await transaction.queryOne<WebhookEventRow>(
      "SELECT message_event_id FROM whatsapp_webhook_events WHERE provider = $1 AND provider_event_id = $2",
      [provider.name, event.eventId],
    );

    if (duplicate) {
      const message = await getMessageEvent(transaction, duplicate.message_event_id);
      const session = await getChatSession(transaction, message.chatSessionId);
      return { session, message, duplicate: true };
    }

    const opened = recoverSession(await getOrCreateWhatsAppSession(transaction, event.fromPhoneNumber, now, routeConversationIdentity));
    const session = endsPhoto(event) && !shopKeepsPhoto ? await forgetPhoto(transaction, opened) : opened;
    // The reply was resolved before this transaction; retry if the conversation moved on since then.
    if (categoryResolution.kind === "matched" && !(await isCategoryBrowsePromptCurrent(transaction, session))) {
      throw new Error("Conversation state conflict; retry this inbox event.");
    }
    if ((boundChoice.kind === "matched" || priceSearch || cancelSale || followSale || (ownListing && listingTurn.previous)) && (session.id !== existingSession?.id || session.stateVersion !== existingSession.stateVersion)) {
      throw new Error("Conversation state conflict; retry this inbox event.");
    }
    turnChoices.sessionId = session.id;
    const storedMetadata = readChatMetadata(session);
    const activeMetadata: ChatMetadata = !commerceEnabled ? {} : pureGreetingRequested || categoryBrowseRequested || keepsOrderCard
      ? storedMetadata
      : activeConversationMetadata(storedMetadata, session.lastMessageAt, now);
    // An exact command, or the planner naming that piece of shop work. Words such as "business status" alone are neither.
    const plannedShopWork = (type: ConversationIntentType) => Boolean(plan.intents?.some((decision) => decision.type === type));
    const shopStatusAsked = isSellerStatusCommand(event.body)
      || (plan.intent === "seller_registration" && plannedShopWork("read_seller_workspace_status"));
    const shopVerificationAsked = isSellerVerificationCommand(event.body)
      || (plan.intent === "seller_registration" && plannedShopWork("seller_protected_handoff_action"));
    const sellerAttentionRequested = commerceEnabled && !notUnderstood
      && (merchantSystemSellerReadRequest?.kind === "low_stock"
        || (Boolean(input.retentionSellerAttentionEnabled)
          && (isSellerAttentionRequest(event.body) || (plan.intent === "seller_orders" && plannedShopWork("seller_attention_reads")))))
      && !supportRequested
      && !conversationSupportHold;
    const buyerReorderRequested = commerceEnabled && !notUnderstood
      && Boolean(input.retentionReorderEnabled)
      && isBuyerReorderRequest(event.body)
      && !supportRequested
      && !conversationSupportHold;
    const purchaseHistory = commerceEnabled && !notUnderstood && isBuyerOrderHistoryRequest(event.body);
    const ambiguousOrders = purchaseHistory && route.intent === "seller_orders" && event.messageType === "text";
    const account = ambiguousOrders ? existingUserIdentity ?? await findUserByPhoneNumber(transaction, event.fromPhoneNumber) : undefined;
    const buyerPurchaseHistoryRequested = purchaseHistory && (ambiguousOrders
      ? !account || !await merchantForOwner(transaction, account.id)
      : route.roleContext !== "seller" && route.intent !== "seller_orders");
    const buyerOrderHistoryRequested = commerceEnabled && !notUnderstood
      && !buyerReorderRequested
      && (buyerPurchaseHistoryRequested || returnIssueMenuRequested || Boolean(returnIssueChoice) || (Boolean(input.retentionPostPurchaseEnabled) && Boolean(requestedPostPurchaseOperation)))
      && !supportRequested
      && !conversationSupportHold;
    const boundedRequest = commerceEnabled && !notUnderstood ? parseBuyerProductReference(event.body) : undefined;
    const buyerGoalTerminalRequest = commerceEnabled && !notUnderstood ? parseBuyerGoalTerminalRequest(event.body) : undefined;
    const boundedWorkflowRequest = commerceEnabled && !notUnderstood ? parseBuyerWorkflowReference(event.body) : undefined;
    const sellerWorkflowRequest = commerceEnabled && !notUnderstood ? parseSellerWorkflowReference(event.body) : undefined;
    const canUseBuyerReference = commerceEnabled && (route.intent === "buyer_discovery"
      || planningSession?.currentIntent === "buyer_discovery"
      || boundedRequest?.kind === "demonstrative"
      || (boundedRequest?.kind === "ordinal" && /\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/i.test(event.body ?? "")));
    const supplySelectionIndex = commerceEnabled ? buyerSelectionIndex(event.body, undefined) : undefined;
    const nativeRecommendationCount = activeMetadata.buyerDiscovery?.recommendations?.length ?? 0;
    const externalRecommendationCount = activeMetadata.buyerDiscovery?.externalRecommendations?.length ?? 0;
    const selectsCurrentExternalRecommendation = supplySelectionIndex !== undefined
      && supplySelectionIndex > nativeRecommendationCount
      && supplySelectionIndex <= nativeRecommendationCount + externalRecommendationCount;
    // With a product picked, a sentence that only mentions a position is talk about it, not a new choice.
    const mentionsPosition = hasPickedProduct(activeMetadata.buyerDiscovery) && boundedRequest?.kind === "ordinal" && !statedPosition(event.body);
    const candidateProductReference = commerceEnabled && boundedRequest && canUseBuyerReference && !selectsCurrentExternalRecommendation && !mentionsPosition
      ? await resolveBoundedBuyerProductReference(transaction, { chatSessionId: session.id, message: event.body, now })
      : undefined;
    const boundedProductReference = candidateProductReference?.outcomeId ? candidateProductReference : undefined;
    const boundedWorkflowReference = commerceEnabled && boundedWorkflowRequest && !supportRequested && !conversationSupportHold
      ? await resolveBoundedBuyerWorkflowReference(transaction, { chatSessionId: session.id, message: event.body, now })
      : undefined;
    const buyerGoalTerminalReference = commerceEnabled && buyerGoalTerminalRequest && !supportRequested && !conversationSupportHold
      ? await resolveBoundedBuyerGoalTerminalRequest(transaction, { chatSessionId: session.id, message: event.body, now })
      : undefined;
    const genericSellerWorkflowOperation = commerceEnabled && session.roleContext === "seller"
      ? returnLaterContinueRequested
        ? "resume" as const
        : returnLaterCloseRequested
          ? "abandon" as const
          : undefined
      : undefined;
    const sellerWorkflowReference = commerceEnabled && !supportRequested && !conversationSupportHold
      ? sellerWorkflowRequest
        ? await resolveBoundedSellerWorkflowReference(transaction, { chatSessionId: session.id, message: event.body, now })
        : genericSellerWorkflowOperation
          ? await resolveLatestSellerWorkflowReference(transaction, { chatSessionId: session.id, operation: genericSellerWorkflowOperation, now })
          : undefined
      : undefined;
    // A command that binds to real work (seller attention, reorder, order history, a product, cart, order, goal or seller
    // workflow reference, a shop status check or shop verification) always reaches its own handler, even when it also
    // sounds like a goodbye or a question about Neo.
    let conversationalReply = notUnderstood ? preparedConversationalReply : preparedConversationalReply
      && !preparedConversationalReply.alongsideTask
      && !sellerAttentionRequested
      && !buyerReorderRequested
      && !buyerOrderHistoryRequested
      && !boundedProductReference
      && !boundedWorkflowReference
      && !buyerGoalTerminalReference
      && !sellerWorkflowReference
      && !shopStatusAsked
      && !shopVerificationAsked
      && !isSensitiveIdentityMessage(event.body)
      && (commerceEnabled
        || preparedConversationalReply.kind === "about_neo"
        || !isCommerceDisabledRequest({ body: event.body, routeIntent: route.intent, hasCommercePayload: Boolean(parsedEvent.flowResponse || event.catalogOrder || event.referredProduct) }))
      ? preparedConversationalReply
      : undefined;
    let boundedCartId: string | undefined;
    let buyerSavedCartRecoveryId: string | undefined;
    let boundedOrderNumber: string | undefined;
    let boundedWorkflowRecovery: "cart" | "order" | undefined;
    if (boundedWorkflowReference?.status === "resolved" && boundedWorkflowReference.targetId) {
      if (boundedWorkflowReference.request.kind === "cart" && session.userId) {
        boundedCartId = boundedWorkflowReference.targetId;
        buyerSavedCartRecoveryId = boundedCartId;
      } else if (boundedWorkflowReference.request.kind === "order") {
        try {
          boundedOrderNumber = (await getOrder(transaction, boundedWorkflowReference.targetId)).orderNumber;
        } catch {
          boundedWorkflowRecovery = "order";
        }
      } else {
        boundedWorkflowRecovery = boundedWorkflowReference.request.kind;
      }
    } else if (boundedWorkflowReference && boundedWorkflowReference.status !== "missing") {
      boundedWorkflowRecovery = boundedWorkflowReference.request.kind;
    }
    if (boundedCartId) {
      plan = groundBuyerPreActionReadPlan(plan, { includeSavedCart: true });
      route = { ...routeFromConversationPlan(plan), state: "buyer_order_address_pending" };
      decisionTrace = createConversationDecisionTrace(plan, event.body);
    } else if (boundedOrderNumber || (boundedWorkflowReference?.request.kind === "order" && boundedWorkflowReference.status !== "missing")) {
      route = {
        intent: "order_tracking",
        roleContext: "buyer",
        state: "order_tracking_intent",
        action: "none",
        selectionIndex: 0,
        needsClarification: false,
        clarificationQuestion: "",
      };
      decisionTrace = {
        ...decisionTrace,
        intents: [{ type: "track_order", confidence: 1 }],
        entities: {},
        proposedStateChanges: [],
        requiredTools: ["get_order_status"],
        missingInformation: boundedOrderNumber ? [] : ["A current buyer-owned order reference"],
        requiresConfirmation: false,
        confirmationProvided: false,
        responsePlan: "Resolve the bounded order only through the authenticated order-status read path.",
      };
    } else if (buyerGoalTerminalReference) {
      route = {
        intent: "buyer_discovery",
        roleContext: "buyer",
        state: "buyer_goal_terminal_intent",
        action: "none",
        selectionIndex: 0,
        needsClarification: false,
        clarificationQuestion: "",
      };
      decisionTrace = {
        ...decisionTrace,
        intents: [{ type: "unknown", confidence: 1 }],
        entities: {},
        proposedStateChanges: [],
        requiredTools: [],
        missingInformation: [],
        requiresConfirmation: false,
        confirmationProvided: false,
        responsePlan: "Close only the fresh session-scoped buyer commerce goal without changing domain records or bypassing pending confirmation controls.",
      };
    } else if (sellerWorkflowReference) {
      route = {
        intent: sellerWorkflowReference.request.workflow,
        roleContext: "seller",
        state: sellerWorkflowDefaultState(sellerWorkflowReference.request.workflow),
        action: "none",
        selectionIndex: 0,
        needsClarification: false,
        clarificationQuestion: "",
      };
      decisionTrace = {
        ...decisionTrace,
        intents: [{ type: "unknown", confidence: 1 }],
        entities: {},
        proposedStateChanges: [],
        requiredTools: [],
        missingInformation: [],
        requiresConfirmation: false,
        confirmationProvided: false,
        responsePlan: "Resolve only the named seller workflow from fresh session-scoped shadow state, then revalidate ownership.",
      };
    }
    if (sellerAttentionRequested) {
      plan = retentionConversationPlan(plan, {
        intent: "seller_orders",
        roleContext: "seller",
        semanticIntent: "seller_attention_reads",
        requiredTools: ["get_seller_attention_summary"],
        responsePlan: "Read the seller attention summary from current authoritative commerce state without changing it.",
      });
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    } else if (buyerReorderRequested) {
      plan = retentionConversationPlan(plan, {
        intent: "order_tracking",
        roleContext: "buyer",
        semanticIntent: "buyer_reorder_action",
        requiredTools: ["get_reorder_candidate"],
        responsePlan: "Resolve the latest eligible owned order, revalidate every item, and create only a reviewed cart.",
      });
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    } else if (buyerOrderHistoryRequested) {
      plan = retentionConversationPlan(plan, {
        intent: "order_tracking",
        roleContext: "buyer",
        semanticIntent: "buyer_order_history_reads",
        requiredTools: ["list_buyer_orders"],
        responsePlan: requestedPostPurchaseOperation
          ? "Resolve the operation only against a current buyer-owned order."
          : returnIssueMenuRequested || returnIssueChoice
            ? "Resolve the current buyer-owned order and open only its protected return-case intake."
          : "List the buyer's five most recent owned orders and offer bounded post-purchase actions.",
      });
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const sellerWorkspaceStatusRead = !sellerAttentionRequested && shopStatusAsked
      || (sellerWorkflowReference?.request.workflow === "seller_registration" && sellerWorkflowReference.request.operation === "resume");
    if (sellerWorkspaceStatusRead) {
      plan = groundSellerWorkspaceStatusReadPlan(plan, {
        resume: sellerWorkflowReference?.request.workflow === "seller_registration" && sellerWorkflowReference.request.operation === "resume",
      });
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const verificationFlowWithoutConsent = isSellerIdentityFlowKey(event.flowResponse?.flow_type) && !hasExplicitVerificationConsent(event);
    const sellerProtectedHandoffAction = !sellerWorkspaceStatusRead && !verificationFlowWithoutConsent
      && (shopVerificationAsked || (isSellerIdentityFlowKey(event.flowResponse?.flow_type) && hasExplicitVerificationConsent(event)));
    if (sellerProtectedHandoffAction) {
      plan = groundSellerProtectedHandoffActionPlan(plan);
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const sellerProductReadMode = conversationalReply
      ? undefined
      : merchantSystemSellerReadRequest?.kind === "inventory"
      ? "catalogue" as const
      : sellerProductReadModeForTurn({
          plan,
          body: event.body,
          workflowReference: sellerWorkflowReference,
        });
    if (sellerProductReadMode) {
      plan = groundSellerProductReadPlan(plan, {
        mode: sellerProductReadMode,
        resume: sellerWorkflowReference?.request.workflow === "product_creation" && sellerWorkflowReference.request.operation === "resume",
      });
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const sellerProductPublicationAction = !conversationalReply && activeMetadata.productCreation?.step === "confirm"
      && isBoundProductPublishConfirmation(event.body, activeMetadata.productCreation);
    if (sellerProductPublicationAction) {
      plan = groundSellerProductPublicationActionPlan(plan);
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const sellerOrderReadMode = sellerAttentionRequested || conversationalReply
      ? undefined
      : merchantSystemSellerReadRequest?.kind === "sales_today" || merchantSystemSellerReadRequest?.kind === "unpaid_orders"
        ? "list" as const
        : sellerOrderReadModeForTurn({
            plan,
            metadata: activeMetadata,
            body: event.body,
            workflowReference: sellerWorkflowReference,
          });
    if (sellerOrderReadMode) {
      plan = groundSellerOrderReadPlan(plan, {
        mode: sellerOrderReadMode,
        resume: sellerWorkflowReference?.request.workflow === "seller_orders" && sellerWorkflowReference.request.operation === "resume",
      });
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const sellerOrderActionIntent = !conversationalReply && activeMetadata.sellerOrders?.step === "selected" && event.body
      ? sellerOrderActionForTurn(activeMetadata.sellerOrders, event.body)
      : undefined;
    if (sellerOrderActionIntent) {
      plan = groundSellerOrderFulfilmentActionPlan(plan, sellerOrderActionIntent);
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const knownPayoutUserForPlan = commerceEnabled ? await findUserByPhoneNumber(transaction, event.fromPhoneNumber) : undefined;
    const knownCreatorForPlan = knownPayoutUserForPlan ? await creatorForUser(transaction, knownPayoutUserForPlan.id) : undefined;
    const sellerPayoutRead = !conversationalReply && (plan.intent === "seller_payouts" || sellerWorkflowReference?.request.workflow === "seller_payouts")
      && !(knownCreatorForPlan && !knownPayoutUserForPlan?.roles.includes("merchant_owner"));
    if (sellerPayoutRead) {
      plan = groundSellerPayoutReadPlan(plan, {
        resume: sellerWorkflowReference?.request.workflow === "seller_payouts" && sellerWorkflowReference.request.operation === "resume",
      });
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const sellerCustomerReadMode = conversationalReply ? undefined : sellerCustomerReadModeForTurn({
      plan,
      metadata: activeMetadata,
      body: event.body,
      workflowReference: sellerWorkflowReference,
    });
    if (sellerCustomerReadMode) {
      plan = groundSellerCustomerReadPlan(plan, {
        mode: sellerCustomerReadMode,
        resume: sellerWorkflowReference?.request.workflow === "seller_customers" && sellerWorkflowReference.request.operation === "resume",
      });
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const sellerCustomerFollowUpTemplate = conversationalReply ? undefined : activeMetadata.sellerCustomers?.step === "selected" && event.body
      ? sellerFollowUpTemplateIntent(event.body)
      : activeMetadata.sellerCustomers?.step === "preview"
        && isBoundSellerFollowUpConfirmation(event.body, activeMetadata.sellerCustomers.confirmation)
        ? activeMetadata.sellerCustomers.confirmation?.template
        : undefined;
    if (sellerCustomerFollowUpTemplate) {
      plan = groundSellerCustomerFollowUpActionPlan(plan);
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    if (boundedProductReference) {
      const unavailableOrdinal = boundedProductReference.status === "missing" && boundedProductReference.request.kind === "ordinal";
      route = {
        intent: "buyer_discovery",
        roleContext: "buyer",
        state: "buyer_discovery_search",
        action: "none",
        selectionIndex: boundedProductReference.target?.index
          ?? (boundedProductReference.request.kind === "ordinal" ? boundedProductReference.request.index : 0),
        needsClarification: boundedProductReference.status !== "resolved" && !unavailableOrdinal,
        clarificationQuestion: boundedProductReference.status === "ambiguous"
          ? `Which option do you mean? Choose an option from 1 to ${boundedProductReference.options.length}.`
          : "That option is no longer available in the current results. Search again for fresh options.",
      };
      decisionTrace = {
        ...decisionTrace,
        intents: [{ type: "select_product", confidence: 1 }],
        entities: {},
        proposedStateChanges: [],
        requiredTools: [],
        missingInformation: boundedProductReference.status === "resolved" || unavailableOrdinal ? [] : [route.clarificationQuestion],
        requiresConfirmation: false,
        confirmationProvided: false,
        responsePlan: "Resolve the selected product only from the latest bounded result outcome.",
      };
    }
    // A seller label is not authority to create a workspace or grant an owner role.
    const pendingShop = isActiveSellerRegistration(activeMetadata) || isActiveProductCreation(activeMetadata);
    const sellerStep = route.intent === "seller_registration" || route.intent === "product_creation"
      || (pendingShop && route.intent === "unknown") || sellerProtectedHandoffAction;
    const ownerAction = (route.intent === "seller_orders" && !sellerOrderReadMode)
      || (route.intent === "seller_customers" && !sellerCustomerReadMode);
    const checkWorkspace = commerceEnabled && !supportRequested && !conversationSupportHold && !input.lateEvent
      && !hasSensitiveIdentityEvent(event) && !verificationFlowWithoutConsent && !sellerWorkspaceStatusRead
      && !sellerProductReadMode && !sellerWorkflowReference && !directReply && (sellerStep || ownerAction);
    const shopUser = checkWorkspace
      ? await findOrCreateWhatsAppUser(transaction, event.fromPhoneNumber, "seller", now, event.channelRoute) : undefined;
    const existingShop = shopUser && await merchantForOwner(transaction, shopUser.id);
    const missingWorkspace = checkWorkspace && (!existingShop || (sellerStep && !await storeForMerchant(transaction, existingShop.id)));
    const retirePrompt = missingWorkspace && pendingShop;
    if (missingWorkspace) {
      conversationalReply = { kind: "chat", knownHelpPhrase: false, source: "fallback",
        body: ownerAction || existingShop ? "I couldn’t verify access to that shop."
          : noShopReply };
      plan = { ...plan, intent: "unknown", roleContext: "unknown", action: "none", requiredTools: [],
        proposedStateChanges: [], semanticDelta: undefined, confirmationProvided: false, needsClarification: false };
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const explicitIntentSwitch = Boolean(boundedProductReference || boundedWorkflowReference || buyerGoalTerminalReference || sellerWorkflowReference)
      || isExplicitIntentSwitch(planningSession?.currentIntent, route.intent, event.body);
    let metadata = explicitIntentSwitch && !buyerGoalTerminalReference && !categoryBrowseRequested
      ? resetEphemeralConversationMetadata(activeMetadata)
      : activeMetadata;
    if (retirePrompt) {
      metadata = { ...metadata };
      delete metadata.sellerRegistration;
      delete metadata.productCreation;
    }
    if (boundedOrderNumber) metadata = { ...metadata, orderTracking: { orderNumber: boundedOrderNumber } };
    if (sellerWorkflowReference?.status === "resolved" && sellerWorkflowReference.request.operation === "resume") {
      if (sellerWorkflowReference.request.workflow === "seller_orders") {
        const resumedSellerOrders = sellerOrdersCheckpoint(
          sellerWorkflowReference.checkpointData,
          sellerWorkflowReference.targetType === "seller_order" ? sellerWorkflowReference.targetId : undefined,
        );
        metadata = {
          ...metadata,
          sellerOrders: resumedSellerOrders ?? (sellerWorkflowReference.targetType === "seller_order" && sellerWorkflowReference.targetId
            ? { step: "selected", selectedOrderId: sellerWorkflowReference.targetId, selectedOrderNumber: sellerWorkflowReference.label }
            : { step: "list" }),
        };
      } else {
        const resumedSellerCustomers = sellerCustomersCheckpoint(
          sellerWorkflowReference.checkpointData,
          sellerWorkflowReference.targetType === "seller_customer" ? sellerWorkflowReference.targetId : undefined,
        );
        metadata = {
          ...metadata,
          sellerCustomers: resumedSellerCustomers ?? (sellerWorkflowReference.targetType === "seller_customer" && sellerWorkflowReference.targetId
            ? { step: "selected", selectedBuyerId: sellerWorkflowReference.targetId }
            : { step: "list" }),
        };
      }
    }
    let boundedReferenceRecovery: "ambiguous" | "stale" | undefined;
    if (boundedProductReference) {
      const liveResults: CatalogueSearchResult[] = [];
      for (const option of boundedProductReference.options) {
        const result = await publishedCatalogueVariant(transaction, option.variantId);
        if (result) liveResults.push(result);
      }
      const liveRecommendations = rankBuyerRecommendations(liveResults);
      metadata = {
        ...metadata,
        buyerDiscovery: {
          step: "results",
          query: boundedProductReference.canonicalQuery,
          recommendations: liveRecommendations,
        },
      };
      if (boundedProductReference.status === "resolved" && boundedProductReference.target) {
        const liveIndex = liveRecommendations.findIndex((recommendation) => recommendation.variantId === boundedProductReference.target?.variantId);
        if (liveIndex >= 0) route.selectionIndex = liveIndex + 1;
        else boundedReferenceRecovery = "stale";
      } else if (boundedProductReference.status !== "missing") {
        boundedReferenceRecovery = boundedProductReference.status === "ambiguous" ? "ambiguous" : "stale";
      }
    }
    let previousCommerceState = metadata.commerceState ?? emptyCommerceSessionState(now);
    if (commerceEnabled && session.userId && previousCommerceState.buyer.cartId) {
      const durableCart = await getBuyerCart(transaction, previousCommerceState.buyer.cartId, session.userId);
      if (durableCart) {
        previousCommerceState = syncCommerceSessionState(previousCommerceState, {
          cartId: durableCart.id,
          cartVersion: durableCart.version,
          cartItems: durableCart.items.map((item) => ({
            productId: item.productId,
            variantId: item.productVariantId,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
          })),
          now,
        });
      }
    }
    if (commerceEnabled && !conversationalReply && !buyerSavedCartRecoveryId && previousCommerceState.buyer.cartId && isCartSubmissionFollowUp(event.body)) {
      buyerSavedCartRecoveryId = previousCommerceState.buyer.cartId;
      plan = groundBuyerPreActionReadPlan(plan, { includeSavedCart: true });
      route = { ...routeFromConversationPlan(plan), state: "buyer_order_address_pending" };
      decisionTrace = createConversationDecisionTrace(plan, event.body);
    }
    if (plan.intent === "buyer_discovery" && isExplicitBuyerPriceLimitRemoval(event.body)) {
      plan = groundExplicitBuyerPriceLimitRemovalPlan(plan, previousCommerceState);
      decisionTrace = createConversationDecisionTrace(plan, event.body, decisionTrace.id);
      route = routeFromConversationPlan(plan);
    }
    const durableGoals = commerceEnabled ? await openConversationGoals(transaction, session.id) : [];
    if (durableGoals.length > 0) {
      previousCommerceState = syncCommerceSessionState(previousCommerceState, {
        activeGoals: durableGoals.map((goal) => ({ type: goal.type, status: goal.status === "cancelled" ? "pending" : goal.status, checkpoint: goal.checkpoint })),
        now,
      });
    }
    const policyEligible = commerceEnabled && (Boolean(input.assistantDialoguePolicyEnabled) || categoryBrowseRequested)
      && (plan.intent === "buyer_discovery"
        || (plan.intent === "order_tracking" && isPlainOrderTrackingRead(event.body))
        || (plan.intent === "order_tracking" && Boolean(plan.semanticDelta && ["buyer_order_cancellation", "buyer_refund_request", "buyer_order_review"].includes(plan.semanticDelta.goal.type)))
        || plan.intent === "privacy_request"
        || supportRequested
        || conversationSupportHold
        || Boolean(sellerOrderReadMode)
        || sellerPayoutRead
        || Boolean(sellerCustomerReadMode)
        || sellerWorkspaceStatusRead
        || Boolean(sellerProductReadMode)
        || sellerProtectedHandoffAction
        || sellerProductPublicationAction
        || Boolean(sellerOrderActionIntent)
        || Boolean(sellerCustomerFollowUpTemplate))
      && plan.action === "none"
      && !event.referredProduct
      && !event.catalogOrder
      && !["address", "payment_method", BUYER_CHECKOUT_FLOW_KEY].includes(event.flowResponse?.flow_type ?? "");
    if (policyEligible && plan.semanticDelta) {
      const policyResult = applyBuyerDiscoveryDialoguePolicy({
        enabled: true,
        message: event.body ?? "",
        currentState: previousCommerceState,
        trace: decisionTrace,
        semanticDelta: plan.semanticDelta,
        previousOutcome: await latestBuyerDiscoveryOutcome(transaction, session.id),
        action: plan.action,
      });
      decisionTrace = policyResult.trace;
      if (policyResult.applied) {
        plan = {
          ...plan,
          needsClarification: policyResult.needsClarification ?? plan.needsClarification,
          clarificationQuestion: policyResult.clarificationQuestion ?? plan.clarificationQuestion,
          missingInformation: decisionTrace.missingInformation,
          requiredTools: decisionTrace.requiredTools,
          responsePlan: decisionTrace.responsePlan,
        };
        route = routeFromConversationPlan(plan);
        dialoguePolicyNotice = policyResult.notice;
      }
    }
    const applicableDecisionTrace = plan.intents?.length && plan.confidence < 0.55
      ? { ...decisionTrace, entities: {}, proposedStateChanges: [] }
      : decisionTrace;
    const turnFocus: import("./property-watch").TurnFocus = { sessionId: session.id, current: previousCommerceState.focus };
    let commerceState = applyConversationDecision(previousCommerceState, applicableDecisionTrace, now);
    if (plan.intent === "buyer_discovery" && event.messageType === "text" && event.body && !event.referredProduct) {
      const changedProduct = reconcileSearchBudget(event.body, previousCommerceState.buyer, commerceState.buyer);
      if (changedProduct && isExplicitBuyerPriceLimitRemoval(event.body)) dialoguePolicyNotice = undefined;
    }
    const previousInboundBody = await latestInboundMessageBody(transaction, session.id);
    // Conversation about Neo or a goodbye runs no workflow read or write. Only a known help phrasing ("help", "menu",
    // "what can you do") also resets the ephemeral workflow, as it always has; any other such turn leaves the task untouched.
    const isConversationalTurn = Boolean(conversationalReply);
    const isGeneralHelp = Boolean(conversationalReply?.knownHelpPhrase);
    const isWebLookupTurn = Boolean(preparedWebLookupReply);
    let conversationalReplySent = false;
    let webLookupReplySent = false;
    const isBroadBuyerRequestWithoutProduct = commerceEnabled && route.intent === "buyer_discovery" && !event.referredProduct && isBroadBuyerRequest(event.body ?? "");
    const flowType = event.flowResponse?.flow_type;
    const isSellerVerification = commerceEnabled && !sellerWorkspaceStatusRead && (isSellerIdentityFlowKey(flowType) || shopVerificationAsked || isSensitiveIdentityMessage(event.body));
    const isPrivacyRequest = route.intent === "privacy_request" && !isSellerVerification;
    const isSellerRegistration =
      commerceEnabled &&
      !isWebLookupTurn &&
      !isPrivacyRequest &&
      !isConversationalTurn &&
      (isSellerVerification || route.intent === "seller_registration" || (!explicitIntentSwitch && isActiveSellerRegistration(metadata)));
    const isProductCreation = commerceEnabled && !isWebLookupTurn && !isConversationalTurn && !isSellerRegistration && (route.intent === "product_creation" || (!explicitIntentSwitch && isActiveProductCreation(metadata)));
    const knownPayoutUser = knownPayoutUserForPlan;
    const knownCreator = knownCreatorForPlan;
    const isPayoutRequest = commerceEnabled && !isWebLookupTurn && !isConversationalTurn && !isSellerRegistration && !isProductCreation && route.intent === "seller_payouts";
    const isCreatorPayouts = isPayoutRequest && Boolean(knownCreator) && !knownPayoutUser?.roles.includes("merchant_owner");
    const isSellerPayouts = isPayoutRequest && !isCreatorPayouts;
    const isSellerOrders = commerceEnabled && !isWebLookupTurn && !isConversationalTurn && !sellerAttentionRequested && !isSellerRegistration && !isProductCreation && !isSellerPayouts && !isCreatorPayouts && (route.intent === "seller_orders" || (route.intent === "unknown" && isActiveSellerOrders(metadata)));
    const isSellerCustomers =
      commerceEnabled && !isWebLookupTurn && !isConversationalTurn && !isSellerRegistration && !isProductCreation && !isSellerPayouts && !isSellerOrders && (route.intent === "seller_customers" || (route.intent === "unknown" && isActiveSellerCustomers(metadata)));
    const isOrderTracking =
      commerceEnabled && !isWebLookupTurn && !isConversationalTurn && !buyerOrderHistoryRequested && !buyerReorderRequested &&
      !isSellerRegistration && !isProductCreation && !isSellerPayouts && !isSellerOrders && !isSellerCustomers
      && (route.intent === "order_tracking" || Boolean(requestedOrderRemedy) || Boolean(pendingOrderRemedyConfirmation)
        || (existingSession?.state === "order_remedy_confirmation_pending" && isGenericOrWrongActionConfirmation(event.body)));
    decisionTrace.requiredTools = mergeRequiredConversationTools(decisionTrace.requiredTools, [
      ...(sellerAttentionRequested ? ["get_seller_attention_summary" as const] : []),
      ...(buyerOrderHistoryRequested ? ["list_buyer_orders" as const] : []),
      ...(buyerReorderRequested ? ["get_reorder_candidate" as const] : []),
      ...(isOrderTracking ? ["get_order_status" as const] : []),
      ...(commerceEnabled && sellerOrderReadMode === "list" ? ["list_seller_orders" as const] : []),
      ...(commerceEnabled && sellerOrderReadMode === "detail" ? ["get_seller_order" as const] : []),
      ...(commerceEnabled && sellerPayoutRead ? ["get_seller_payout_summary" as const] : []),
      ...(commerceEnabled && sellerCustomerReadMode === "list" ? ["list_seller_customers" as const] : []),
      ...(commerceEnabled && sellerCustomerReadMode === "detail" ? ["get_seller_customer" as const] : []),
      ...(commerceEnabled && sellerWorkspaceStatusRead ? ["get_seller_workspace_status" as const] : []),
      ...(commerceEnabled && sellerProductReadMode === "catalogue" ? ["list_seller_catalogue" as const] : []),
      ...(commerceEnabled && sellerProductReadMode === "draft" ? ["get_seller_product_draft" as const] : []),
      ...(buyerSavedCartRecoveryId ? ["get_buyer_saved_cart" as const, "get_buyer_pending_checkout" as const] : []),
      ...(commerceEnabled && existingSession?.state === "buyer_order_confirmation_pending" && !pendingOrderConfirmation && isGenericOrWrongActionConfirmation(event.body) ? ["get_buyer_pending_checkout" as const] : []),
      ...(pendingPrivacyDeletionConfirmation ? ["record_privacy_request" as const] : []),
      ...(supportRequested || (conversationSupportHold && !pureGreetingRequested) ? ["request_human_support" as const] : []),
    ]);
    if (!commerceEnabled) {
      decisionTrace.requiredTools = decisionTrace.requiredTools.filter((tool) => tool === "record_privacy_request" || tool === "request_human_support");
    }
    const isBuyerDiscovery =
      commerceEnabled &&
      !isWebLookupTurn &&
      !isConversationalTurn &&
      !isSellerRegistration &&
      !isProductCreation &&
      !isSellerPayouts &&
      !isCreatorPayouts &&
      !isSellerOrders &&
      !isSellerCustomers &&
      !isOrderTracking &&
      (Boolean(event.referredProduct) || Boolean(event.catalogOrder) || flowType === "address" || flowType === "payment_method" || flowType === BUYER_CHECKOUT_FLOW_KEY || route.intent === "buyer_discovery" || (route.intent === "unknown" && isActiveBuyerDiscovery(metadata)));
    const isPublicGroupDealSearch = isBuyerDiscovery && isGroupDealSearch(event.body ?? "");
    decisionTrace.requiredTools = mergeRequiredConversationTools(decisionTrace.requiredTools, [
      ...(isPublicGroupDealSearch ? ["search_active_group_deals" as const] : []),
    ]);
    const pickTurn = isBuyerDiscovery ? pickedProductTurn(metadata.buyerDiscovery, event.body, conversationDecisionChangesSearch(decisionTrace)) : undefined;
    const picksAgain = Boolean(pickTurn?.position) && (!boundedProductReference || boundedProductReference.status === "resolved");
    if (pickTurn) decisionTrace.requiredTools = decisionTrace.requiredTools.filter((tool) => tool !== "search_products");
    const buyerMessageHasCatalogueMatch = isBuyerDiscovery && !pickTurn && await buyerMessageMatchesCatalogue(db, event.body);
    const buyerHasContextualProductMessage = isBuyerDiscovery
      && isContextualBuyerProductFollowUp(event.body)
      && (Boolean(event.referredProduct) || Boolean(metadata.buyerDiscovery?.recommendations?.length));
    const repeatsCartContext = isCartSubmissionFollowUp(event.body)
      && ["buyer_order_address_pending", "buyer_multi_item_cart_saved", "buyer_multi_item_cart_resubmit_required"].includes(existingSession?.state ?? "");
    const hasStructuredBuyerPayload = Boolean(event.referredProduct) || Boolean(event.catalogOrder) || flowType === "address" || flowType === "payment_method" || flowType === BUYER_CHECKOUT_FLOW_KEY || repeatsCartContext;
    const missingRequiredConfirmation = decisionTrace.requiresConfirmation && !decisionTrace.confirmationProvided && !requestedOrderRemedy;
    const routeNeedsClarification = !hasStructuredBuyerPayload
      && (missingRequiredConfirmation || (route.needsClarification && !buyerMessageHasCatalogueMatch && !buyerHasContextualProductMessage && !picksAgain));
    // "What do you have?" is answered with what is actually listed, never with a question back about what they want.
    // A typed message that carries an action, media, a pick from shown results or a narrowing of them is never an overview.
    const refinesShownResults = Boolean(plan.semanticDelta && (plan.semanticDelta.reference?.type === "last_result_set"
      || plan.semanticDelta.dialogueActs.some((act) => ["refine", "relax", "replace", "reject", "correct", "compare", "select"].includes(act))));
    const catalogueOverviewRequested = isBuyerDiscovery
      && event.messageType === "text"
      && !event.media
      && !event.location
      && !hasStructuredBuyerPayload
      && !missingRequiredConfirmation
      && !buyerMessageHasCatalogueMatch
      && !buyerHasContextualProductMessage
      && !isPublicGroupDealSearch
      && route.action === "none"
      && !route.selectionIndex
      && !refinesShownResults
      && (Boolean(plan.catalogueOverview) || isBroadBuyerRequestWithoutProduct);
    let catalogueOverviewShown: { productCount: number; categoryCount: number; highlightCount: number; selectable: boolean } | undefined;
    // Whether this turn actually asked a clarifying question, so the recorded check says if its outcome reached anyone.
    let clarificationQuestionAsked = false;
    if (catalogueOverviewRequested) {
      // Browsing reads what is listed and nothing else: no search, other tool, state change or goal rides along with it.
      decisionTrace = {
        ...decisionTrace,
        intents: [{ type: "general_conversation", confidence: decisionTrace.intents[0]?.confidence ?? 1 }],
        requiredTools: [],
        proposedStateChanges: [],
        semanticDelta: undefined,
      };
    }
    const parsedIntent = isConversationalTurn || isWebLookupTurn
      ? "unknown"
      : isSellerRegistration
      ? "seller_registration"
      : isProductCreation
        ? "product_creation"
        : isSellerPayouts
          ? "seller_payouts"
          : isSellerOrders
            ? "seller_orders"
            : isSellerCustomers
              ? "seller_customers"
              : isOrderTracking
                ? "order_tracking"
                : isBuyerDiscovery
                  ? "buyer_discovery"
                  : isPrivacyRequest
                    ? "privacy_request"
                    : commerceEnabled ? route.intent : "unknown";
    const user = shopUser ?? await findOrCreateWhatsAppUser(db, event.fromPhoneNumber, commerceEnabled && !isWebLookupTurn && !directReply && !missingWorkspace && !isBuyerDiscovery && !buyerOrderHistoryRequested && !buyerReorderRequested && !savedIntentChoice && !notificationControl
      && (isSellerPayouts || isSellerOrders || isSellerCustomers || sellerAttentionRequested) ? "seller" : "assistant", now, event.channelRoute);
    await noteWish?.(transaction, user.id);
    const listing = itemSearch && (savedRequest || isConversationalTurn)
      ? await personalSearchReply(transaction, event, user.id, itemSearch, input) : undefined;
    let roleContext =
      isSellerRegistration || isProductCreation || isSellerPayouts || isSellerOrders || isSellerCustomers || sellerAttentionRequested ? "seller" : isBuyerDiscovery || buyerOrderHistoryRequested || buyerReorderRequested ? "buyer" : route.roleContext === "unknown" ? roleContextForUser(user) : route.roleContext;
    let currentIntent: ChatIntent = parsedIntent;
    let state = isPrivacyRequest
      ? "privacy_request_intent"
      : sellerAttentionRequested
        ? "seller_attention_summary"
      : buyerReorderRequested
        ? "buyer_reorder_review"
      : buyerOrderHistoryRequested
        ? "buyer_order_history"
      : isSellerRegistration
        ? "seller_registration_collect_business_name"
        : isProductCreation
        ? "product_creation_collect_details"
        : isSellerPayouts
          ? "seller_payouts_summary"
          : isSellerOrders
            ? "seller_orders_list"
            : isSellerCustomers
              ? "seller_customers_list"
              : isOrderTracking
                ? "order_tracking_intent"
                : isBuyerDiscovery
                  ? "buyer_discovery_search"
                  : route.state;
    if (!privateTurn && !activityTurn && !clarifyCancel && !isWithheldMessage(event.body) && (metadata.personalSalePrompt || metadata.saleCancel || metadata.savedRequestPrompt)) {
      metadata = { ...metadata };
      delete metadata.personalSalePrompt;
      delete metadata.saleCancel;
      if (!saleTurn) delete metadata.savedRequestPrompt;
    }
    // The photo outlives a turn only while that turn is shopping for it. A choice, a sale, a listing, a cancel,
    // another photo or another topic forgets it.
    if (metadata.pendingItemPhoto && !shownPhoto && !shopKeepsPhoto) {
      metadata = { ...metadata };
      delete metadata.pendingItemPhoto;
    }
    let nextMetadata = metadata;
    let outboundMessage: MessageEventRecord | undefined;
    let greetingSource: "model" | "fallback" | undefined;
    let merchant: MerchantRecord | undefined;
    let store: StoreRecord | undefined;
    let product: ProductRecord | undefined;
    let variant: ProductVariantRecord | undefined;
    let recommendations: BuyerRecommendation[] | undefined;
    let selectedRecommendation: BuyerRecommendation | undefined;
    let order: OrderRecord | undefined;
    let payment: PaymentRecord | undefined;
    let cart: CartRecord | undefined;
    let privacyRequest: PrivacyRequestRecord | undefined;
    let supportCase: SupportCaseRecord | undefined;
    let responseComposition: GroundedBuyerDiscoveryResponse | undefined;
    let appliedBuyerGoalTerminalOperation: BuyerGoalTerminalOperation | undefined;
    let handledSellerWorkflow: SellerWorkflow | undefined;
    let sellerWorkflowResumeRejected = false;
    const merchantSystemRead = merchantSystemSellerReadRequest && input.merchantSystemConnectorRegistry
      ? await executeMerchantSystemSellerRead(transaction, input.merchantSystemConnectorRegistry, {
          actorUserId: user.id,
          message: event.body ?? "",
          now,
        })
      : undefined;
    const discoveryQuery = isBuyerDiscovery && !pickTurn ? commerceSearchQuery(event.body, commerceState, metadata) : undefined;
    const readPlan: ConversationReadPlanResult = !commerceEnabled || isWebLookupTurn
      ? { plan: [], results: [], executed: [], missing: [] }
      : merchantSystemRead?.status === "ok"
      ? merchantSystemRead.value
      : merchantSystemRead
        ? failedMerchantSystemSellerReadPlan(merchantSystemSellerReadRequest!, merchantSystemRead.code)
        : await (input.conversationReadPlanExecutor ?? executeConversationReadPlan)(transaction, {
      requiredTools: decisionTrace.requiredTools,
      searchQuery: isBuyerDiscovery && !catalogueOverviewRequested ? discoveryQuery : undefined,
      groupDealQuery: isPublicGroupDealSearch ? discoveryQuery : undefined,
      now: new Date(now),
      selectedVariantId: metadata.buyerDiscovery?.selectedVariantId,
      orderReference: isOrderTracking
        ? orderNumberFromTrackingRequest(event.body)
          ?? (buyerItemTrackingRequested ? undefined : metadata.orderTracking?.orderNumber ?? metadata.buyerDiscovery?.orderNumber)
        : undefined,
      orderLookupText: isOrderTracking && isPlainOrderTrackingRead(event.body) && !orderNumberFromTrackingRequest(event.body)
        && (buyerItemTrackingRequested || (!metadata.orderTracking?.orderNumber && !metadata.buyerDiscovery?.orderNumber))
        ? event.body
        : undefined,
      actorPhoneNumber: isOrderTracking ? event.fromPhoneNumber : undefined,
      actorUserId: isOrderTracking || sellerAttentionRequested || buyerOrderHistoryRequested || buyerReorderRequested || Boolean(sellerOrderReadMode) || sellerPayoutRead || Boolean(sellerCustomerReadMode) || sellerWorkspaceStatusRead || Boolean(sellerProductReadMode) || Boolean(buyerSavedCartRecoveryId) || (existingSession?.state === "buyer_order_confirmation_pending" && !pendingOrderConfirmation && isGenericOrWrongActionConfirmation(event.body)) ? user.id : undefined,
      buyerOrderId: buyerReorderRequested
        ? await buyerOrderIdFromReorderRequest(transaction, user.id, event.body) ?? activeMetadata.buyerRetention?.latestOrderId
        : undefined,
      buyerCartId: buyerSavedCartRecoveryId,
      buyerCartReferenceStatus: buyerSavedCartRecoveryId ? "resolved" : boundedWorkflowReference?.request.kind === "cart" ? "stale" : undefined,
      buyerCheckoutChatSessionId: isOrderTracking || buyerOrderHistoryRequested || buyerReorderRequested || buyerSavedCartRecoveryId || (existingSession?.state === "buyer_order_confirmation_pending" && !pendingOrderConfirmation && isGenericOrWrongActionConfirmation(event.body)) ? session.id : undefined,
      sellerOrderId: sellerOrderReadMode === "detail"
        ? sellerOrderSelectedId(metadata, event.body, sellerWorkflowReference)
        : undefined,
      sellerOrderReference: sellerOrderReadMode === "detail" ? orderNumberFromTrackingRequest(event.body) : undefined,
      sellerOrderReferenceStatus: sellerOrderReadMode === "detail" && sellerWorkflowReference
        ? sellerWorkflowReference.status === "resolved" ? "resolved" : sellerWorkflowReference.status === "expired" ? "stale" : "missing"
        : undefined,
      sellerOrderListItems: sellerOrderReadMode === "list"
        ? async (sellerMerchant) => await sellerOrderWorkListFacts(transaction, sellerMerchant)
        : undefined,
      sellerOrderReadDetails: sellerOrderReadMode === "detail"
        ? async (sellerMerchant, sellerOrder) => await sellerOrderDetailFact(transaction, sellerMerchant, sellerOrder)
        : undefined,
      sellerPayoutReferenceStatus: sellerPayoutRead && sellerWorkflowReference?.request.workflow === "seller_payouts"
        ? sellerWorkflowReference.status === "resolved" ? "resolved" : sellerWorkflowReference.status === "expired" ? "stale" : "missing"
        : undefined,
      sellerPayoutReadSummary: sellerPayoutRead
        ? async (sellerMerchant) => await sellerPayoutSummaryFact(transaction, sellerMerchant)
        : undefined,
      sellerCustomerId: sellerCustomerReadMode === "detail"
        ? sellerCustomerSelectedId(metadata, event.body, sellerWorkflowReference)
        : undefined,
      sellerCustomerReferenceStatus: sellerCustomerReadMode === "detail" && sellerWorkflowReference
        ? sellerWorkflowReference.status === "resolved" ? "resolved" : sellerWorkflowReference.status === "expired" ? "stale" : "missing"
        : undefined,
      sellerCustomerListItems: sellerCustomerReadMode === "list"
        ? async (sellerMerchant) => await sellerCustomerListFacts(transaction, sellerMerchant)
        : undefined,
      sellerCustomerReadDetails: sellerCustomerReadMode === "detail"
        ? async (sellerMerchant, buyerId) => await sellerCustomerDetailFact(transaction, sellerMerchant, buyerId)
        : undefined,
      sellerWorkspaceReferenceStatus: sellerWorkspaceStatusRead && sellerWorkflowReference?.request.workflow === "seller_registration"
        ? sellerWorkflowReference.status === "resolved" ? "resolved" : sellerWorkflowReference.status === "expired" ? "stale" : "missing"
        : undefined,
      sellerProductReferenceStatus: sellerProductReadMode === "draft"
        ? sellerWorkflowReference?.status === "resolved" ? "resolved" : sellerWorkflowReference?.status === "expired" ? "stale" : "missing"
        : undefined,
      sellerProductCheckpoint: sellerProductReadMode === "draft" && sellerWorkflowReference?.status === "resolved"
        ? sellerProductCheckpointInput(sellerWorkflowReference.checkpointData)
        : undefined,
        });
    const plannedBuyerRecommendations = readPlan.catalogueResults === undefined
      ? undefined
      : await retentionAwareBuyerRecommendations(transaction, {
          buyerId: user.id,
          query: discoveryQuery ?? "",
          results: readPlan.catalogueResults,
          enabled: Boolean(input.retentionPersonalizationEnabled),
        });
    const supplyQuery = discoveryQuery;
    const recordedSupply = input.supplyOrchestrator && supplyQuery && readPlan.catalogueResults !== undefined
      ? await recordCommerceSupplySearch(transaction, {
          buyerId: user.id,
          chatSessionId: session.id,
          rawRequest: event.body ?? supplyQuery,
          normalizedQuery: supplyQuery,
          requirements: {
            colour: commerceState.buyer.colour,
            size: commerceState.buyer.size,
            quantity: commerceState.buyer.quantity,
            location: commerceState.buyer.location,
            deliveryTiming: commerceState.buyer.deliveryTiming,
            minimumPriceNaira: commerceState.buyer.minimumPriceNaira,
            maximumPriceNaira: commerceState.buyer.maximumPriceNaira,
          },
          search: await input.supplyOrchestrator.search({
            db: transaction,
            query: supplyQuery,
            nativeResults: readPlan.catalogueResults,
            now,
            includeExternalWhenNativeAvailable: input.supplyComparisonEnabled === true,
          }),
          now,
        })
      : undefined;
    const plannedExternalRecommendations = recordedSupply && (!recordedSupply.demand.nativeSupplyAvailable || input.supplyComparisonEnabled === true)
      ? rankCommerceSupplyOffers(recordedSupply.offers)
          .filter((offer) => offer.providerKind !== "neo_native_seller" && (offer.availability === "listed" || offer.availability === "in_stock"))
          .slice(0, 3)
          .map(externalBuyerRecommendation)
      : undefined;
    if (buyerSavedCartRecoveryId && !readPlan.buyerSavedCartContext) boundedWorkflowRecovery = "cart";
    const completedToolExecutions: ConversationToolExecution[] = [];
    let actionReplayBinding: ConversationActionReplayBinding | undefined;
    const messageId = createSortableId(new Date(now));

    await transaction.execute(
      `INSERT INTO message_events (
        id, chat_session_id, provider, direction, provider_message_id, message_type, body,
        media_url, parsed_intent, ai_response_id, raw_payload, created_at
      ) VALUES ($1, $2, $3, 'inbound', $4, $5, $6, $7, $8, $9, $10, $11)`,
      [messageId,
      session.id,
      provider.name,
      required(event.providerMessageId, "Provider message id"),
      event.messageType,
      nullable(inboundBody),
      nullable(event.mediaUrl),
      parsedIntent,
      nullable(plan.providerResponseId),
      JSON.stringify(event.rawPayload),
      now],
    );

    await transaction.execute(
      `INSERT INTO whatsapp_webhook_events (id, message_event_id, provider, provider_event_id, payload_json, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), messageId, provider.name, required(event.eventId, "Provider event id"), JSON.stringify(event.rawPayload), now],
    );

    if (input.lateEvent) {
      const stopped = command?.kind === "stop_all" && input.verifiedEvent && input.inboxEvent
        && await hasAppliedNotificationStop(transaction, user.id, input.inboxEvent.id);
      outboundMessage = await insertOutboundWhatsAppMessage(
        db,
        session,
        provider,
        stopped ? textInputPrompt(notificationCommandReply(command)) : commerceEnabled
          ? clarificationMenuMessage("That message arrived after a newer one, so I did not make any commerce changes. Please review the latest details and confirm again.")
          : textInputPrompt("That message arrived after a newer one, so I did not make any changes. Please send your latest request again."),
        now,
      );
      const changed = await transaction.execute(
        `UPDATE chat_sessions SET user_id = $1, last_message_at = $2, state_version = state_version + 1
         WHERE id = $3 AND state_version = $4`,
        [user.id, now, session.id, session.stateVersion],
      );
      if (Number(changed.changes) !== 1) throw new Error("Conversation state conflict; retry this inbox event.");
      const updatedSession = await getChatSession(transaction, session.id);
      const message = await getMessageEvent(transaction, messageId);
      return { session: updatedSession, message, duplicate: false, outboundMessage };
    }

    const postPurchaseOrder = requestedPostPurchaseOperation
      ? selectBuyerOrderForPostPurchase(
          readPlan.buyerOrderHistoryContext?.orders ?? [],
          activeMetadata.buyerRetention?.latestOrderId,
          orderNumberFromTrackingRequest(event.body),
        )
      : undefined;
    const typedPostPurchaseRequest = requestedPostPurchaseOperation && postPurchaseOrder
      ? await requestOrderSupportSubject(transaction, {
          chatSessionId: session.id,
          buyerId: user.id,
          orderId: postPurchaseOrder.orderId,
          requestType: requestedPostPurchaseOperation,
          idempotencyKey: `post-purchase:${user.id}:${postPurchaseOrder.orderId}:${requestedPostPurchaseOperation}`,
          messageEventId: messageId,
        })
      : undefined;
    const openCase = await openSupportCaseForSession(transaction, session.id);
    if (notUnderstood && conversationalReply) {
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = commerceEnabled ? session.roleContext : "unknown";
      state = isInactiveConversation(session.lastMessageAt, now) ? "identified" : session.state;
      nextMetadata = activeMetadata;
      commerceState = previousCommerceState;
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(conversationalReply.body), now);
      // Only this reply is marked, and no older question's mark is carried over: a “yes” now answers this one.
      await transaction.execute("UPDATE message_events SET parsed_intent = concat_ws(' ', parsed_intent, $2::text) WHERE id = $1", [outboundMessage.id, ASKED_MEANING]);
      conversationalReplySent = true;
    } else if (supportRequested || (openCase?.automationScope === "conversation" && !pureGreetingRequested) || typedPostPurchaseRequest) {
      const supportAction = await executeRegisteredConversationAction({
        tool: "request_human_support",
        authorization: {
          kind: "verified_requester",
          chatSessionId: session.id,
          sessionUserId: session.userId ?? user.id,
          actorUserId: user.id,
          requesterUserId: user.id,
          idempotencyKey: `support-request:${session.id}:${user.id}`,
        },
        execute: async () => await openSupportCase(transaction, {
          chatSessionId: session.id,
          requesterUserId: user.id,
          reason: typedPostPurchaseRequest
            ? `Buyer requested ${requestedPostPurchaseOperation?.replaceAll("_", " ")} for ${postPurchaseOrder?.orderNumber}`
            : supportRequested ? "User requested a human support agent" : openCase?.reason ?? "Conversation is awaiting human support",
          severity: openCase?.severity ?? "normal",
          source: "whatsapp",
          automationScope: typedPostPurchaseRequest ? "subject" : openCase?.automationScope ?? "none",
          messageEventId: messageId,
          now,
        }),
        summarize: (handoff): HumanSupportActionFact => ({
          authorization: {
            kind: "verified_requester",
            chatSessionId: session.id,
            sessionUserId: session.userId ?? user.id,
            actorUserId: user.id,
            requesterUserId: user.id,
          },
          supportCaseId: handoff.supportCase.id,
          supportReference: handoff.supportCase.reference,
          status: handoff.supportCase.status === "assigned" ? "assigned" : "open",
          duplicate: handoff.duplicate,
          severity: handoff.supportCase.severity,
          slaDueAt: handoff.supportCase.slaDueAt,
          slaStatus: Date.parse(now) > Date.parse(handoff.supportCase.slaDueAt) ? "overdue" : "within_sla",
          transcriptCheckpoint: handoff.supportCase.transcriptCheckpoint,
          resumeState: {
            roleContext: handoff.supportCase.resumeState.roleContext,
            currentIntent: handoff.supportCase.resumeState.currentIntent,
            state: handoff.supportCase.resumeState.state,
            stateVersion: handoff.supportCase.resumeState.stateVersion,
          },
          automationScope: handoff.supportCase.automationScope,
          automationStatus: supportAutomationStatus(handoff.supportCase),
          expectedHandling: supportExpectedHandling(handoff.supportCase),
        }),
      });
      const supportBindingFact: HumanSupportActionFact = {
        authorization: {
          kind: "verified_requester",
          chatSessionId: session.id,
          sessionUserId: session.userId ?? user.id,
          actorUserId: user.id,
          requesterUserId: user.id,
        },
        supportCaseId: supportAction.value.supportCase.id,
        supportReference: supportAction.value.supportCase.reference,
        status: supportAction.value.supportCase.status === "assigned" ? "assigned" : "open",
        duplicate: supportAction.value.duplicate,
        severity: supportAction.value.supportCase.severity,
        slaDueAt: supportAction.value.supportCase.slaDueAt,
        slaStatus: Date.parse(now) > Date.parse(supportAction.value.supportCase.slaDueAt) ? "overdue" : "within_sla",
        transcriptCheckpoint: supportAction.value.supportCase.transcriptCheckpoint,
        resumeState: {
          roleContext: supportAction.value.supportCase.resumeState.roleContext,
          currentIntent: supportAction.value.supportCase.resumeState.currentIntent,
          state: supportAction.value.supportCase.resumeState.state,
          stateVersion: supportAction.value.supportCase.resumeState.stateVersion,
        },
        automationScope: supportAction.value.supportCase.automationScope,
        automationStatus: supportAutomationStatus(supportAction.value.supportCase),
        expectedHandling: supportExpectedHandling(supportAction.value.supportCase),
      };
      actionReplayBinding = createConversationActionReplayBinding({
        tool: "request_human_support",
        decisionId: decisionTrace.id,
        messageEventId: messageId,
        chatSessionId: session.id,
        sessionUserId: session.userId ?? user.id,
        actorUserId: user.id,
        subjectType: "support_case",
        subjectId: supportAction.value.supportCase.id,
        idempotencyKey: `support-request:${session.id}:${user.id}`,
        resultIdentity: supportAction.value.supportCase.id,
        resultStatus: supportBindingFact.status,
        resultReference: supportAction.value.supportCase.reference,
        result: supportBindingFact,
      }, required(input.identityHashSecret, "Conversation action replay attestation key"));
      supportCase = supportAction.value.supportCase;
      completedToolExecutions.push(supportAction.execution);
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = session.roleContext;
      state = session.state;
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      responseComposition = input.assistantGroundedResponseEnabled
        ? composeGroundedHumanSupportResponse({ fact: supportAction.execution.result as HumanSupportActionFact })
        : undefined;
      const supportOutcome = selectedSupportChannelAdapter.opened({
        supportCase,
        state,
        roleContext: session.roleContext,
        duplicate: supportAction.value.duplicate,
        orderNumber: postPurchaseOrder?.orderNumber,
        subjectType: typedPostPurchaseRequest ? requestedPostPurchaseOperation : undefined,
        composedBody: responseComposition?.body,
      });
      state = supportOutcome.state;
      outboundMessage = await insertOutboundWhatsAppMessage(
        transaction,
        session,
        provider,
        supportChannelOutcomeMessage(supportOutcome),
        now,
      );
    } else if (supportContinueRequested && openCase) {
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = session.roleContext === "unknown" ? roleContextForUser(user) : session.roleContext;
      state = session.state;
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      const continueOutcome = selectedSupportChannelAdapter.continued(openCase, state);
      const prefix = continueOutcome.body;
      const content = commerceEnabled && hasActiveGreetingWorkflow(session, metadata)
        ? await activeWorkflowGreetingMessage(transaction, { session, user, metadata, prefix, appUrl: input.appUrl, now })
        : textInputPrompt(prefix);
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, content, now);
    } else if (savedIntentChoice) {
      currentIntent = "buyer_discovery";
      roleContext = "buyer";
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      const unavailableQuery = metadata.buyerDiscovery?.step === "results" && !metadata.buyerDiscovery.recommendations?.length
        ? metadata.buyerDiscovery.query?.trim()
        : undefined;
      if (savedIntentChoice === "notify" && savedRequestsOpen) {
        // The private path asks again and grants no alert consent.
        const saved = unavailableQuery ? await handleSavedRequestTurn(transaction, {
          participantId: user.id, tenantId: event.channelRoute?.tenantId ?? "neo", routeBinding: routeConversationIdentity ?? session.id,
          inboundEventId: event.eventId, body: `Save request: ${unavailableQuery}`,
        }) : undefined;
        state = "buyer_saved_request";
        if (saved?.prompt) nextMetadata = { ...metadata, savedRequestPrompt: saved.prompt };
        outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider,
          savedRequestMessage(saved ?? { replyText: "Search for the product first, then ask me to save it.", controls: [] }), now);
      } else if (savedIntentChoice === "decline") {
        state = "buyer_saved_intent_declined";
        outboundMessage = await insertOutboundWhatsAppMessage(
          transaction,
          session,
          provider,
          interactiveButtons("Okay. I won’t save this request or send availability alerts.", [{ id: "Browse categories", title: "Browse categories" }]),
          now,
        );
      } else if (!unavailableQuery) {
        state = "buyer_saved_intent_unavailable";
        outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt("There isn’t a current unavailable request to save. Search for a product first."), now);
      } else {
        const existingIntent = (await listBuyerSavedIntents(transaction, user.id)).find(
          (intent) => intent.intentType === "search" && intent.normalizedQuery?.toLowerCase() === unavailableQuery.toLowerCase(),
        );
        const intent = existingIntent ?? await saveBuyerIntent(transaction, { buyerId: user.id, intentType: "search", query: unavailableQuery, sourceChannel: "whatsapp" });
        await setBuyerNotificationConsent(transaction, {
          buyerId: user.id,
          purpose: "saved_search_match",
          granted: true,
          templateName: "neo_search_v1",
          templateVersion: "1",
          now,
        });
        state = "buyer_saved_intent_active";
        outboundMessage = await insertOutboundWhatsAppMessage(
          transaction,
          session,
          provider,
          interactiveButtons(`I’ll notify you when ${intent.label} becomes available. You can change this at any time.`, [
            { id: "Notification settings", title: "Notification settings" },
          ]),
          now,
        );
      }
    } else if (savedRequest) {
      currentIntent = "buyer_discovery";
      roleContext = "buyer";
      state = "buyer_saved_request";
      // The button below the reply saves the product named here, so the chat has to remember it.
      nextMetadata = priceSearch?.item
        ? { ...metadata, buyerDiscovery: { step: "results", query: priceSearch.query, saveOffer: priceSearch } } : metadata;
      commerceState = previousCommerceState;
      const saved = (await handleSavedRequestTurn(transaction, {
        ...savedRequestTurn, participantId: user.id, previousBody: priceSearch ? previousInboundBody : undefined,
        offer: priceSearch?.item ? priceSearch : metadata.buyerDiscovery?.recommendations?.length ? undefined : metadata.buyerDiscovery?.saveOffer, tenantId: event.channelRoute?.tenantId ?? "neo",
        routeBinding: routeConversationIdentity ?? session.id, inboundEventId: event.eventId,
      }))!;
      if (saved.prompt) nextMetadata = { ...nextMetadata, savedRequestPrompt: saved.prompt };
      const combined = listing && `${listing}\n\n${saved.replyText}`;
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider,
        savedRequestMessage(combined && combined.length <= 1024 ? { ...saved, replyText: combined } : saved), now);
    } else if (notificationControl) {
      currentIntent = "buyer_discovery";
      roleContext = "buyer";
      state = "buyer_notification_preferences";
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      if (notificationControl !== "settings") {
        const availabilityGranted = notificationControl === "turn_on_availability";
        const purposes: NotificationPurpose[] = notificationControl === "turn_off_all"
          ? ["restock_alert", "price_alert", "checkout_reminder", "saved_search_match"]
          : ["restock_alert", "saved_search_match"];
        for (const purpose of purposes) {
          await setBuyerNotificationConsent(transaction, {
            buyerId: user.id,
            purpose,
            granted: availabilityGranted,
            templateName: purpose === "restock_alert" ? "neo_restock_v1" : purpose === "saved_search_match" ? "neo_search_v1" : purpose === "price_alert" ? "neo_price_v1" : "neo_checkout_v1",
            templateVersion: "1",
            now,
          });
        }
      }
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, await buyerNotificationPreferencesMessage(transaction, user.id), now);
    } else if (returnLaterContinueRequested && !sellerWorkflowReference) {
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = session.roleContext;
      state = session.state;
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      outboundMessage = await insertOutboundWhatsAppMessage(
        transaction,
        session,
        provider,
        await activeWorkflowGreetingMessage(transaction, { session, user, metadata, prefix: "Here’s your refreshed checkpoint.", appUrl: input.appUrl, now }),
        now,
      );
    } else if (pureGreetingRequested) {
      const conversationHold = openCase?.automationScope === "conversation";
      const activeWorkflow = conversationHold || (commerceEnabled && hasActiveGreetingWorkflow(session, metadata));
      const greeting = greetingForTurn(preparedGreeting, {
        body: event.body ?? "",
        now,
        sequence: Math.max(1, Math.trunc((metadata.presentation?.greetingSequence ?? 0) + 1)),
        firstContact: !existingSession,
        activeWorkflow,
      });
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = commerceEnabled
        ? (session.roleContext === "unknown" ? roleContextForUser(user) : session.roleContext)
        : "unknown";
      // An account can carry the seller role without a shop. With nothing open, it is greeted like anyone else.
      // Read again here: the summary must show a change saved since the greeting was prepared.
      const shop = roleContext === "seller" && !activeWorkflow ? await sellerWorkspace(transaction, user.id) : undefined;
      if (roleContext === "seller" && !activeWorkflow && !shop) roleContext = roleWithoutShop(user);
      state = commerceEnabled ? session.state : "identified";
      nextMetadata = {
        ...metadata,
        presentation: { ...metadata.presentation, greetingSequence: greeting.sequence },
      };
      commerceState = previousCommerceState;
      const content = conversationHold && openCase
        ? textInputPrompt(`${greeting.body}\n\nYour support case ${openCase.reference} is still open, and automation remains paused until an assigned support person resumes the conversation.`)
        : !commerceEnabled
          ? textInputPrompt(greeting.body)
        : session.state === "buyer_order_confirmation_pending"
          ? await buyerCheckoutReturnLaterRecapMessage(transaction, { session, prefix: greeting.body, now })
        : activeWorkflow
          ? session.roleContext === "buyer"
            ? buyerReturnLaterRecapMessage(session, metadata, greeting.body)
            : await activeWorkflowGreetingMessage(transaction, { session, user, metadata, prefix: greeting.body, appUrl: input.appUrl, now })
          : shop
            ? await sellerWorkspaceEntryMessage(transaction, {
                user,
                ...shop,
                appUrl: input.appUrl,
                attentionEnabled: input.retentionSellerAttentionEnabled === true,
                returning: true,
              })
            : textInputPrompt(greeting.body);
      // Telemetry only for turns that actually show the greeting line (an idle seller sees the workspace summary instead).
      if (!commerceEnabled || conversationHold || session.state === "buyer_order_confirmation_pending" || activeWorkflow || !shop) greetingSource = greeting.source;
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, content, now);
    } else if (categoryBrowseRequested) {
      const preserved = !isIdleForBuyerBrowse(session.state, activeMetadata);
      currentIntent = preserved ? (chatIntentValue(session.currentIntent) ?? "buyer_discovery") : "buyer_discovery";
      roleContext = preserved ? session.roleContext : "buyer";
      state = preserved ? session.state : "buyer_discovery_search";
      // With a step waiting on an answer, send the plain list so a later number still answers that step.
      const browseCatalogue = await listedCatalogue(transaction, now);
      const renderedCategoryBrowse = !preserved && !hasUnfinishedDraft(activeMetadata) ? renderCategoryBrowseOffer(session, browseCatalogue, event.eventId, now) : undefined;
      nextMetadata = {
        ...(preserved ? metadata : { ...metadata, buyerDiscovery: { step: "results", recommendations: [] } }),
        ...(renderedCategoryBrowse ? { presentation: { ...metadata.presentation, categoryBrowseOffer: renderedCategoryBrowse.offer } } : {}),
      };
      outboundMessage = await insertOutboundWhatsAppMessage(
        transaction,
        session,
        provider,
        renderedCategoryBrowse?.content ?? categoryBrowseMessage(browseCatalogue),
        now,
      );
      if (renderedCategoryBrowse) nextMetadata = { ...nextMetadata, presentation: { ...nextMetadata.presentation, categoryBrowseMessageId: outboundMessage.id } };
    } else if (isPrivacyRequest) {
      currentIntent = "privacy_request";
      roleContext = roleContextForUser(user);
      if (pendingPrivacyDeletionConfirmation) {
        try {
          const claimed = await beginPendingActionExecution<PendingPrivacyDeletionRequestPayload>(transaction, {
            actionId: pendingPrivacyDeletionConfirmation.actionId,
            actionType: "request_privacy_deletion",
            chatSessionId: session.id,
            actorUserId: user.id,
            payloadDigest: pendingPrivacyDeletionConfirmation.payloadDigest,
            confirmationEventId: event.providerMessageId,
            now,
          });
          if (claimed.payload.userId !== user.id) throw new PendingActionError("wrong_actor", "Privacy request does not belong to this user.");
          const privacyAction = await executeRegisteredConversationAction({
            tool: "record_privacy_request",
            authorization: {
              kind: "verified_identity",
              chatSessionId: session.id,
              sessionUserId: session.userId ?? user.id,
              actorUserId: user.id,
              subjectUserId: user.id,
              idempotencyKey: `privacy-deletion:${user.id}`,
            },
            execute: async () => await createPrivacyDeletionRequest(transaction, { userId: user.id, phoneNumber: event.fromPhoneNumber }),
            summarize: (result): PrivacyDeletionActionFact => privacyDeletionActionFact(session, user.id, result.request, result.duplicate),
          });
          await completePendingAction(transaction, claimed.id, { privacyRequestId: privacyAction.value.request.id }, now);
          const privacyBindingFact = privacyDeletionActionFact(session, user.id, privacyAction.value.request, privacyAction.value.duplicate);
          actionReplayBinding = createConversationActionReplayBinding({
            tool: "record_privacy_request",
            decisionId: decisionTrace.id,
            messageEventId: messageId,
            chatSessionId: session.id,
            sessionUserId: session.userId ?? user.id,
            actorUserId: user.id,
            subjectType: "user",
            subjectId: user.id,
            idempotencyKey: `privacy-deletion:${user.id}`,
            resultIdentity: privacyAction.value.request.id,
            resultStatus: privacyBindingFact.status,
            resultReference: privacyAction.value.request.confirmationCode,
            confirmationId: pendingPrivacyDeletionConfirmationId(claimed),
            result: privacyBindingFact,
          }, required(input.identityHashSecret, "Conversation action replay attestation key"));
          privacyRequest = privacyAction.value.request;
          completedToolExecutions.push(privacyAction.execution);
          responseComposition = input.assistantGroundedResponseEnabled
            ? composeGroundedPrivacyDeletionResponse({ fact: privacyAction.execution.result as PrivacyDeletionActionFact })
            : undefined;
          const recordedOutcome = privacyChannelAdapter.recorded(privacyRequest, responseComposition?.body);
          state = recordedOutcome.state;
          outboundMessage = await insertOutboundWhatsAppMessage(
            transaction,
            session,
            provider,
            privacyChannelOutcomeMessage(recordedOutcome),
            now,
          );
        } catch (error) {
          if (!(error instanceof PendingActionError)) throw error;
          // A second tap on a confirmation that did submit a request reports that request as it stands now.
          const used = await completedPendingAction(transaction, { ...pendingPrivacyDeletionConfirmation, actionType: "request_privacy_deletion", chatSessionId: session.id, actorUserId: user.id });
          if (used?.resultEntityIds?.privacyRequestId) privacyRequest = await getPrivacyRequest(transaction, used.resultEntityIds.privacyRequestId);
          const usedOutcome = privacyRequest ? privacyChannelAdapter.status(privacyRequest) : privacyChannelAdapter.confirmationInvalid();
          state = usedOutcome.state;
          outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, privacyChannelOutcomeMessage(usedOutcome), now);
        }
      } else if (pendingPrivacyDeletionCancellation) {
        try {
          await cancelPendingAction(transaction, { actionId: pendingPrivacyDeletionCancellation.actionId, chatSessionId: session.id, actorUserId: user.id, now });
          const cancelledOutcome = privacyChannelAdapter.cancelled();
          state = cancelledOutcome.state;
          outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, privacyChannelOutcomeMessage(cancelledOutcome), now);
        } catch (error) {
          if (!(error instanceof PendingActionError)) throw error;
          const invalidOutcome = privacyChannelAdapter.reviewInvalid();
          state = invalidOutcome.state;
          outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, privacyChannelOutcomeMessage(invalidOutcome), now);
        }
      } else {
        privacyRequest = await privacyDeletionRequestForPhone(transaction, event.fromPhoneNumber);
        if (privacyRequest) {
          const statusOutcome = privacyChannelAdapter.status(privacyRequest);
          state = statusOutcome.state;
          outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, privacyChannelOutcomeMessage(statusOutcome), now);
        } else if (privacyDeletionStatusRequested) {
          const emptyOutcome = privacyChannelAdapter.statusEmpty();
          state = emptyOutcome.state;
          outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, privacyChannelOutcomeMessage(emptyOutcome), now);
        } else {
          const open = await latestOpenPendingAction<PendingPrivacyDeletionRequestPayload>(transaction, session.id, "request_privacy_deletion");
          const action = open && Date.parse(open.expiresAt) > Date.parse(now)
            ? open
            : await createPendingPrivacyDeletionRequestAction(transaction, {
                chatSessionId: session.id,
                actorUserId: user.id,
                payload: {
                  userId: user.id,
                  scopeVersion: "neo-privacy-deletion-request-v1",
                  expiresAt: new Date(Date.parse(now) + 24 * 60 * 60 * 1_000).toISOString(),
                },
                displayedSummary: privacyDeletionReviewBody(),
                now,
              });
          const reviewOutcome = privacyChannelAdapter.review(action);
          state = reviewOutcome.state;
          outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, privacyChannelOutcomeMessage(reviewOutcome), now);
        }
      }
    } else if (sellerAttentionRequested) {
      const fact = readPlan.sellerAttentionContext;
      currentIntent = "seller_orders";
      roleContext = "seller";
      state = "seller_attention_summary";
      if (fact) merchant = await getMerchant(transaction, fact.merchantId);
      outboundMessage = await insertOutboundWhatsAppMessage(
        transaction,
        session,
        provider,
        sellerAttentionMessage(fact),
        now,
      );
    } else if (buyerReorderRequested) {
      const candidate = readPlan.buyerReorderCandidateContext?.candidate;
      const reorderChoice = reorderChoiceFromMessage(event.body);
      const unavailableItemIds = candidate?.items.filter((item) => item.blockers.length > 0).map((item) => item.orderItemId) ?? [];
      const hasPriceChanges = candidate?.items.some((item) => item.priceChanged && item.blockers.length === 0) ?? false;
      const choiceCoversBlockers = unavailableItemIds.length === 0 || reorderChoice.excludeUnavailable;
      const choiceCoversPrices = !hasPriceChanges || reorderChoice.acceptCurrentPrices;
      currentIntent = "order_tracking";
      roleContext = "buyer";
      state = "buyer_reorder_review";
      if (candidate?.resolution === "selected" && candidate.order && candidate.candidateToken && choiceCoversBlockers && choiceCoversPrices) {
        decisionTrace.requiredTools = mergeRequiredConversationTools(decisionTrace.requiredTools, ["create_reorder_cart"]);
        const reordered = await executeRegisteredConversationAction({
          tool: "create_reorder_cart",
          authorization: { kind: "verified_buyer", actorUserId: user.id, idempotencyKey: event.providerMessageId },
          execute: async () => await createReorderCart(transaction, {
            buyerId: user.id,
            orderId: candidate.order!.orderId,
            candidateToken: candidate.candidateToken!,
            acceptPriceChanges: reorderChoice.acceptCurrentPrices,
            excludedOrderItemIds: reorderChoice.excludeUnavailable ? unavailableItemIds : [],
          }),
          summarize: (result) => ({
            authorization: {
              kind: "verified_buyer",
              chatSessionId: session.id,
              actorUserId: user.id,
              subjectBuyerId: user.id,
              idempotencyKey: event.providerMessageId,
            },
            sourceOrderId: candidate.order!.orderId,
            cartId: result.cart.id,
            cartVersion: result.cart.version,
            itemCount: result.cart.items.reduce((sum, item) => sum + item.quantity, 0),
            subtotal: result.cart.subtotal,
            currency: result.cart.currency,
            replayed: result.replayed,
            orderCreated: false as const,
            paymentInitiated: false as const,
            inventoryReserved: false as const,
            freshQuoteRequired: true as const,
          }),
        });
        cart = reordered.value.cart;
        completedToolExecutions.push(reordered.execution);
        state = "buyer_multi_item_cart_saved";
        nextMetadata = {
          ...metadata,
          orderTracking: { orderNumber: candidate.order.orderNumber },
          buyerRetention: {
            latestOrderId: candidate.order.orderId,
            latestOrderNumber: candidate.order.orderNumber,
            reorderCandidateToken: candidate.candidateToken,
          },
        };
        outboundMessage = await insertOrderContextMessage(
          transaction,
          { session, provider, appUrl: input.appUrl, now },
          await getOrder(transaction, candidate.order.orderId),
          reorderCartCreatedMessage(candidate, reordered.value.cart),
        );
      } else {
        if (candidate?.order) {
          nextMetadata = {
            ...metadata,
            orderTracking: { orderNumber: candidate.order.orderNumber },
            buyerRetention: {
              latestOrderId: candidate.order.orderId,
              latestOrderNumber: candidate.order.orderNumber,
              ...(candidate.candidateToken ? { reorderCandidateToken: candidate.candidateToken } : {}),
            },
          };
        }
        outboundMessage = candidate?.order
          ? await insertOrderContextMessage(
              transaction,
              { session, provider, appUrl: input.appUrl, now },
              await getOrder(transaction, candidate.order.orderId),
              reorderCandidateMessage(candidate),
            )
          : await insertOutboundWhatsAppMessage(transaction, session, provider, reorderCandidateMessage(candidate), now);
      }
    } else if (buyerOrderHistoryRequested) {
      const orders = readPlan.buyerOrderHistoryContext?.orders ?? [];
      const selected = selectBuyerOrderForPostPurchase(orders, activeMetadata.buyerRetention?.latestOrderId, orderNumberFromTrackingRequest(event.body));
      currentIntent = "order_tracking";
      roleContext = "buyer";
      state = "buyer_order_history";
      if (selected) {
        nextMetadata = {
          ...metadata,
          orderTracking: { orderNumber: selected.orderNumber },
          buyerRetention: { latestOrderId: selected.orderId, latestOrderNumber: selected.orderNumber },
        };
      }
      let content = buyerPurchaseHistoryRequested
        ? buyerPurchaseHistoryMessage(orders)
        : returnIssueMenuRequested
          ? buyerReturnIssueMenuMessage(orders, selected)
          : buyerPostPurchaseMessage(orders, selected, Boolean(requestedPostPurchaseOperation));
      if (returnIssueChoice && selected) {
        const buyerReturn: BuyerReturnMetadata = {
          step: "claim",
          orderId: selected.orderId,
          orderNumber: selected.orderNumber,
          type: returnIssueChoice,
        };
        nextMetadata = {
          ...nextMetadata,
          orderTracking: { orderNumber: selected.orderNumber },
          buyerReturn,
        };
        state = "buyer_return_claim_pending";
        content = buyerReturnClaimPromptMessage(selected, returnIssueChoice);
      }
      outboundMessage = selected
        ? await insertOrderContextMessage(
            transaction,
            { session, provider, appUrl: input.appUrl, now },
            await getOrder(transaction, selected.orderId),
            content,
          )
        : await insertOutboundWhatsAppMessage(transaction, session, provider, content, now);
    } else if (isWebLookupTurn && preparedWebLookupReply) {
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = commerceEnabled ? session.roleContext : "unknown";
      // A step left waiting before the chat went quiet is not revived by an assistant answer.
      state = !commerceEnabled ? "web_lookup_answered" : answeredTurn &&isInactiveConversation(session.lastMessageAt, now) ? "identified" : session.state;
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(preparedWebLookupReply.body), now);
      webLookupReplySent = true;
      // A shopping search answered with links: keep the planner's product, or that it named none, for a later
      // “watch the price”. Home searches are kept by Homes.
      if (preparedWebLookupReply.sourceUrls.length && readAs.intent === "buyer_discovery" && !event.forwarded && !isHousingSearch(event.body)) {
        const product = namedProduct(readAs.extractedEntities?.productQuery) ?? "";
        // The Homes parser knows the spellings of a home (“self con”, “duplex”), whatever the planner called it.
        const subject = product || (event.body ?? "");
        if (!namesSelfContain(subject) && !readHomesDetails(subject, now)?.namesHome && !isHousingSearch(`${product} to rent`)) await transaction.execute(
          "UPDATE message_events SET parsed_intent = concat_ws(' ', parsed_intent, $2::text) WHERE id = $1",
          [outboundMessage.id, SEARCHED + encodeURIComponent(product)]);
      }
    } else if (isGeneralHelp && conversationalReply) {
      nextMetadata = resetEphemeralConversationMetadata(metadata);
      currentIntent = "unknown";
      roleContext = commerceEnabled ? roleContextForUser(user) : "unknown";
      state = "identified";
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(conversationalReply.body), now);
      conversationalReplySent = true;
    } else if (isConversationalTurn && privateTurn) {
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = session.roleContext;
      state = session.state;
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider,
        await privateTurn(transaction, user.id, turnFocus), now);
      // With Commerce off `metadata` is empty, and the earlier pointers are only on the session.
      const pointers = metadata.turnContinuity ?? readChatMetadata(session).turnContinuity;
      if (listedRecords) nextMetadata = { ...metadata, turnContinuity: recordTurnOutcome(listedRecords, pointers, { capability: "reminder", outcome: "switched" }) };
      if (openedRecord) nextMetadata = { ...metadata, turnContinuity: recordTurnOutcome(openedRecord.scope, pointers,
        { capability: openedRecord.target.kind, outcome: "shown", target: openedRecord.target }) };
      // Delivery, retries and a text fallback keep this column, so a later quote can be matched to what the message showed.
      if (turnFocus.shows?.length) await transaction.execute(
        "UPDATE message_events SET parsed_intent=concat_ws(' ', parsed_intent, $2::text) WHERE id=$1", [outboundMessage.id, turnFocus.shows.join(" ")]);
      conversationalReplySent = true;
    } else if (isConversationalTurn && deliveryTurn) {
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = session.roleContext;
      state = session.state;
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      const deliveryUrl = siteMatches && (channel.environment === "local" || channel.environment === "test")
        && input.deliveryUrl === input.interestSite?.origin ? input.deliveryUrl : undefined;
      const delivery = await itemDeliveryTurn(transaction, event, user.id, now, {
        deliveryUrl, stagingOrigin: siteMatches && channel.environment === "staging" ? input.interestSite?.origin : undefined,
      });
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, savedRequestMessage(delivery), now);
      conversationalReplySent = true;
    } else if (isConversationalTurn && itemSearch && !itemSearch.notify) {
      const words = event.body!.trim().slice(0, 500);
      const offer = { id: randomUUID(), query: words, words };
      nextMetadata = { ...metadata, buyerDiscovery: { step: "results", query: words, saveOffer: offer } };
      currentIntent = "buyer_discovery";
      roleContext = "buyer";
      state = listing ? "buyer_discovery_results" : "buyer_discovery_no_results";
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, withSaveRequest(
        listing ?? "I couldn’t find an eligible personal listing for that search. Would you like to save the request?", offer.id), now);
    } else if (isConversationalTurn && conversationalReply) {
      // A goodbye or a question about Neo changes nothing: unfinished work stays exactly where the customer left it.
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = commerceEnabled ? session.roleContext : "unknown";
      state = session.state;
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      if (retirePrompt) {
        currentIntent = "unknown";
        roleContext = roleContextForUser(user);
        state = "identified";
      }
      if (privateReply?.prompt) nextMetadata = { ...metadata, personalSalePrompt: privateReply.prompt };
      // Routed inbox events already record STOP in receipt order. Direct verified turns apply it here.
      const activity = activityTurn ? await activityView(transaction, event, user.id, now, privateEnabled,
        privateEnabled ? (event.channelRoute?.environment === "staging"
          ? verifiedPrivateHomesRoute(input.privateHomesRoute, event.channelRoute)?.homesTenantId
          : input.homesBrowseTenantId) : undefined) : undefined;
      let reply = stop && !input.inboxEvent ? await applyNotificationCommand(transaction, user.id, stop, now)
        : activity ? activity.body
        : interestTurn ? await itemInterestReply(transaction, event, user.id, now, input.interestSite) : conversationalReply.body;
      if ((jobTurn === "reports" || jobTurn === "matches") && event.channelRoute) {
        const context = await isCanonicalParticipantTenant(transaction, event.channelRoute.tenantId)
          && canonicalEntryFromVerifiedRoute(event.channelRoute, event.fromPhoneNumber);
        const participant = context && await resolveCanonicalParticipant(transaction, context);
        reply = participant && participant.userId === user.id
          ? await (jobTurn === "matches" ? jobMatchesReply : latestJobReportReply)(transaction, user.id)
          : "I couldn’t verify access to your job information here.";
      }
      let content = activity ? presentPrivateReply("activity", activity) : textInputPrompt(reply);
      // A bare Cancel must not close either prompt when both are open.
      const review = cancelSale && privateEnabled && channel && /^cancel[.?!]*$/i.test(event.body?.trim() ?? "")
        ? await reminderReviewCancel(transaction, { tenantId: channel.tenantId, routeId: channel.routeId, userId: user.id, now })
        : undefined;
      if (draftEntry && !review) {
        const result = await privateSale(transaction, {
          event, userId: user.id, messageId, sessionId: session.id, now, entry: draftEntry,
          previous: startSale ? undefined : currentSale, cancel: Boolean(cancelSale),
          expiresAt: Date.parse(now) + ACTIVE_CONVERSATION_TTL_MS, photo: input.salePhoto,
        });
        nextMetadata = { ...metadata, personalSalePrompt: result.control ? "private" : undefined, saleCancel: result.control };
        content = result.buttons ? interactiveButtons(result.body, result.buttons) : textInputPrompt(result.body);
      } else if (privateReply?.prompt === "private" || review) {
        const previous = review ? activeMetadata.saleCancel : undefined;
        const control = previous && previous.expiresAt > Date.parse(now) ? previous
          : { id: "sale:cancel:" + randomUUID(), expiresAt: Date.parse(now) + ACTIVE_CONVERSATION_TTL_MS };
        // The question is now the last thing said, so a photo or a bare “yes” does not answer an open sale.
        nextMetadata = { ...nextMetadata, personalSalePrompt: previous?.draft ? undefined : "private", saleCancel: control };
        const buttons = [{ id: control.id, title: "Cancel listing" }];
        if (review) buttons.push({ id: review, title: "Cancel review" });
        const body = review ? "Which do you want to cancel, the listing prompt or the reminder review? Nothing has changed." : reply;
        content = interactiveButtons(body, buttons);
      }
      if (privateEnabled && channel && privateReply?.prompt === "intent" && event.messageType === "image") {
        if (event.media?.kind === "image" && event.media.id && input.assistantToolsEnabled && conversationPlanner.assist && provider.downloadMedia) {
          nextMetadata = { ...nextMetadata, pendingItemPhoto: {
            mediaId: event.media.id, userId: user.id, tenantId: channel.tenantId, routeId: channel.routeId,
            expiresAt: Date.parse(now) + ACTIVE_CONVERSATION_TTL_MS,
          } };
          content = interactiveButtons("What would you like to do with this photo?", [
            { id: "photo:Find similar", title: "Find similar" }, { id: "photo:Sell", title: "Sell this" },
            { id: "photo:Identify item", title: "Identify item" },
          ]);
        } else {
          content = interactiveButtons("Do you want to buy or sell this item?", [{ id: "photo:Buy", title: "Buy" }, { id: "photo:Sell", title: "Sell" }]);
        }
      }
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, content, now);
      if (photoSearched) await transaction.execute(
        "UPDATE message_events SET parsed_intent = concat_ws(' ', parsed_intent, $2::text) WHERE id = $1", [outboundMessage.id, SEARCHED]);
      conversationalReplySent = true;
    } else if (!commerceEnabled) {
      currentIntent = "unknown";
      roleContext = "unknown";
      nextMetadata = metadata;
      commerceState = previousCommerceState;
      const body = hasSensitiveIdentityEvent(event) || isSensitiveIdentityMessage(event.body)
        ? "Please do not share sensitive identity numbers such as NIN or BVN in WhatsApp chat."
        : isCommerceDisabledRequest({ body: event.body, routeIntent: route.intent, hasCommercePayload: Boolean(parsedEvent.flowResponse || event.catalogOrder || event.referredProduct) })
          ? commerceDisabledReply(chatCapabilities)
          : plan.needsClarification && plan.clarificationQuestion.trim()
            ? checkedClarificationQuestion(plan.clarificationQuestion, "unknown", plannedClarification, event.body)
            : fallbackConversationalReply({ kind: "chat", body: event.body ?? "", capabilities: chatCapabilities });
      clarificationQuestionAsked = Boolean(plannedClarification) && plan.needsClarification && body === checkedClarificationQuestion(plan.clarificationQuestion, "unknown", plannedClarification, event.body);
      state = hasSensitiveIdentityEvent(event) || isSensitiveIdentityMessage(event.body)
        ? "sensitive_identity_redacted"
        : isCommerceDisabledRequest({ body: event.body, routeIntent: route.intent, hasCommercePayload: Boolean(parsedEvent.flowResponse || event.catalogOrder || event.referredProduct) })
          ? "commerce_disabled"
          : "identified";
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(body), now);
    } else if (buyerGoalTerminalReference && buyerGoalTerminalReference.status !== "resolved") {
      currentIntent = "unknown";
      roleContext = "buyer";
      state = "buyer_goal_terminal_unavailable";
      const body = "I could not find a fresh shopping goal to close. I made no cart, order, payment, refund, or delivery changes. Send a new product request whenever you are ready.";
      if (input.assistantGroundedResponseEnabled) {
        responseComposition = composeGroundedWorkflowResponse({
          purpose: "goal_terminal_unavailable",
          groundedFacts: [{
            source: "session",
            sourceId: session.id,
            kind: "buyer_goal_unavailable",
            value: { requestedOperation: buyerGoalTerminalReference.request.operation, status: buyerGoalTerminalReference.status },
          }],
          recovery: "refresh_search",
          nextStep: "search_again",
          surface: "text",
          body,
        });
      }
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(responseComposition?.body ?? body), now);
    } else if (buyerGoalTerminalReference) {
      const openCheckout = await latestOpenPendingAction<PendingPlaceOrderPayload>(transaction, session.id, "place_order");
      const cancelReturnLaterTask = isReturnLaterCancelRequest(event.body);
      if (openCheckout && !cancelReturnLaterTask) {
        currentIntent = "buyer_discovery";
        roleContext = "buyer";
        state = "buyer_order_confirmation_pending";
        nextMetadata = {
          ...metadata,
          buyerDiscovery: metadata.buyerDiscovery
            ? { ...metadata.buyerDiscovery, step: "confirm", pendingActionId: openCheckout.id }
            : { step: "confirm", recommendations: [], pendingActionId: openCheckout.id },
        };
        const prefix = "This checkout is still waiting for your choice. Use Pay Now, Edit Checkout, or Cancel below before closing the shopping goal; I made no changes.";
        if (input.assistantGroundedResponseEnabled) {
          responseComposition = composeGroundedWorkflowResponse({
            purpose: "checkout_confirmation",
            groundedFacts: [pendingCheckoutResponseFact(openCheckout, "goal_terminal_blocked_by_confirmation")],
            recovery: "review_confirmation",
            nextStep: "confirm_or_cancel",
            surface: "buttons",
            body: pendingOrderConfirmationBody(openCheckout, prefix),
          });
        }
        outboundMessage = await insertOutboundWhatsAppMessage(
          transaction,
          session,
          provider,
          pendingOrderConfirmationMessage(openCheckout, prefix, responseComposition?.body),
          now,
        );
      } else {
        if (openCheckout) {
          await cancelPendingAction(transaction, { actionId: openCheckout.id, chatSessionId: session.id, actorUserId: user.id, now });
        }
        appliedBuyerGoalTerminalOperation = buyerGoalTerminalReference.request.operation;
        currentIntent = "unknown";
        roleContext = "buyer";
        state = appliedBuyerGoalTerminalOperation === "complete" ? "buyer_goal_completed" : "buyer_goal_abandoned";
        commerceState = emptyCommerceSessionState(now);
        nextMetadata = { ...metadata, buyerDiscovery: undefined, commerceState };
        const body = appliedBuyerGoalTerminalOperation === "complete"
          ? "Marked this shopping goal complete. I did not change any saved cart, order, payment, refund, or delivery. Send a new product request whenever you need me."
          : openCheckout
            ? "Cancelled this unfinished checkout and stopped only this shopping task. No order, payment, stock reservation, refund, or delivery was created."
            : "Stopped this shopping goal. I did not change any saved cart, order, payment, refund, or delivery. Send a new product request whenever you want to start again.";
        if (input.assistantGroundedResponseEnabled) {
          responseComposition = composeGroundedWorkflowResponse({
            purpose: appliedBuyerGoalTerminalOperation === "complete" ? "goal_completed" : "goal_abandoned",
            groundedFacts: [{
              source: "session",
              sourceId: buyerGoalTerminalReference.goalId ?? session.id,
              kind: "buyer_goal_terminal_transition",
              value: { operation: appliedBuyerGoalTerminalOperation, domainRecordsChanged: false },
            }],
            recovery: "none",
            nextStep: "none",
            surface: "text",
            body,
          });
        }
        outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(responseComposition?.body ?? body), now);
      }
    } else if (sellerWorkflowReference && sellerWorkflowReference.status !== "resolved") {
      handledSellerWorkflow = sellerWorkflowReference.request.workflow;
      currentIntent = sellerWorkflowReference.request.workflow;
      roleContext = "seller";
      state = `${sellerWorkflowReference.request.workflow}_reference_expired`;
      const subject = sellerWorkflowSubject(sellerWorkflowReference.request.workflow);
      const staleBody = `I could not find fresh ${subject} to ${sellerWorkflowReference.request.operation}. I did not create a shop, publish a product, start verification, queue a payout, change an order, or send a customer message. Start it again from the seller menu.`;
      if (input.assistantGroundedResponseEnabled && sellerWorkflowReference.request.workflow === "seller_orders") {
        const blocker = readPlan.results.find((result) => result.tool === "get_seller_order")?.blocker ?? "seller_order_reference_stale";
        responseComposition = composeGroundedSellerOrderResponse({ purpose: "seller_order_stale", blocker, body: staleBody });
      } else if (input.assistantGroundedResponseEnabled && sellerWorkflowReference.request.workflow === "seller_payouts") {
        const blocker = readPlan.results.find((result) => result.tool === "get_seller_payout_summary")?.blocker ?? "seller_payout_reference_stale";
        responseComposition = composeGroundedSellerPayoutResponse({ purpose: "seller_payout_stale", blocker, body: staleBody });
      } else if (input.assistantGroundedResponseEnabled && sellerWorkflowReference.request.workflow === "seller_customers") {
        const blocker = readPlan.results.find((result) => result.tool === "get_seller_customer")?.blocker ?? "seller_customer_reference_stale";
        responseComposition = composeGroundedSellerCustomerResponse({ purpose: "seller_customer_stale", blocker, body: staleBody });
      } else if (input.assistantGroundedResponseEnabled && sellerWorkflowReference.request.workflow === "seller_registration") {
        const blocker = readPlan.results.find((result) => result.tool === "get_seller_workspace_status")?.blocker ?? "seller_workspace_reference_stale";
        responseComposition = composeGroundedSellerWorkspaceStatusResponse({ purpose: "seller_workspace_stale", blocker, body: staleBody });
      } else if (input.assistantGroundedResponseEnabled && sellerWorkflowReference.request.workflow === "product_creation") {
        const blocker = readPlan.results.find((result) => result.tool === "get_seller_product_draft")?.blocker ?? "seller_product_reference_stale";
        responseComposition = composeGroundedSellerProductResponse({ purpose: "seller_product_stale", tool: "get_seller_product_draft", blocker, body: staleBody });
      }
      outboundMessage = await insertOutboundWhatsAppMessage(
        transaction,
        session,
        provider,
        textInputPrompt(responseComposition?.body ?? staleBody),
        now,
      );
    } else if (sellerWorkflowReference && sellerWorkflowReference.request.operation !== "resume") {
      handledSellerWorkflow = sellerWorkflowReference.request.workflow;
      currentIntent = sellerWorkflowReference.request.workflow;
      roleContext = "seller";
      const completed = sellerWorkflowReference.request.operation === "complete";
      state = `${sellerWorkflowReference.request.workflow}_${completed ? "completed" : "abandoned"}`;
      nextMetadata = closeSellerWorkflowMetadata(metadata, sellerWorkflowReference.request.workflow, completed);
      const subject = sellerWorkflowSubject(sellerWorkflowReference.request.workflow);
      const terminalVerb = returnLaterCloseRequested ? "Closed only this" : completed ? "Marked" : "Stopped";
      outboundMessage = await insertOutboundWhatsAppMessage(
        transaction,
        session,
        provider,
        textInputPrompt(`${terminalVerb} ${subject}. I did not change any order or send any customer message. I also did not create a shop, publish a product, start verification, or queue a payout. Start a new seller task whenever you are ready.`),
        now,
      );
    } else if (sellerWorkflowReference?.request.operation === "resume" && sellerWorkflowReference.request.workflow === "seller_registration") {
      handledSellerWorkflow = "seller_registration";
      currentIntent = "seller_registration";
      roleContext = "seller";
      const resumed = await sellerWorkspaceStatusReadReply(transaction, {
        appUrl: input.appUrl,
        plannedRead: readPlan,
        provider,
        session,
        groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
        now,
      });
      sellerWorkflowResumeRejected = !resumed.merchant;
      state = resumed.state;
      outboundMessage = resumed.outboundMessage;
      merchant = resumed.merchant;
      store = resumed.store;
      responseComposition = resumed.responseComposition;
      nextMetadata = resumed.sellerRegistration
        ? { ...metadata, sellerRegistration: resumed.sellerRegistration }
        : metadata;
    } else if (sellerWorkflowReference?.request.operation === "resume" && sellerWorkflowReference.request.workflow === "product_creation") {
      handledSellerWorkflow = "product_creation";
      currentIntent = "product_creation";
      roleContext = "seller";
      const resumed = await sellerProductReadReply(transaction, {
        plannedRead: readPlan,
        provider,
        session,
        groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
        now,
      });
      sellerWorkflowResumeRejected = !resumed.merchant;
      state = resumed.state;
      outboundMessage = resumed.outboundMessage;
      merchant = resumed.merchant;
      store = resumed.store;
      responseComposition = resumed.responseComposition;
      nextMetadata = resumed.productCreation
        ? { ...metadata, productCreation: resumed.productCreation }
        : metadata;
    } else if (sellerWorkflowReference?.request.operation === "resume" && sellerWorkflowReference.request.workflow === "seller_payouts") {
      handledSellerWorkflow = "seller_payouts";
      currentIntent = "seller_payouts";
      roleContext = "seller";
      const resumed = await sellerPayoutReadReply(transaction, {
        appUrl: input.appUrl,
        plannedRead: readPlan,
        provider,
        session,
        groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
        now,
      });
      sellerWorkflowResumeRejected = !resumed.merchant;
      state = resumed.state;
      outboundMessage = resumed.outboundMessage;
      merchant = resumed.merchant;
      responseComposition = resumed.responseComposition;
    } else if (plannerRecovery) {
      responseComposition = composeGroundedBuyerDiscoveryResponse({
        purpose: "model_unavailable",
        planner: plannerRecovery.planner,
        retryTarget: chatIntentValue(session.currentIntent) === "buyer_discovery" ? "product_search" : "request",
      });
      currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
      roleContext = session.roleContext === "unknown" ? roleContextForUser(user) : session.roleContext;
      state = "assistant_model_unavailable";
      commerceState = previousCommerceState;
      outboundMessage = await insertOutboundWhatsAppMessage(
        db,
        session,
        provider,
        textInputPrompt(responseComposition.body),
        now,
      );
    } else if (boundedWorkflowRecovery) {
      currentIntent = boundedWorkflowRecovery === "order" ? "order_tracking" : "buyer_discovery";
      roleContext = "buyer";
      state = boundedWorkflowRecovery === "order" ? "order_tracking_reference_expired" : "buyer_cart_reference_expired";
      const body = boundedWorkflowRecovery === "order"
        ? "That order reference is no longer current in this conversation. Send the Neo order reference so I can verify access before showing its status."
        : "That cart reference is no longer active. Send a current catalogue cart again; I have not created an order or payment.";
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(body), now);
    } else if (boundedReferenceRecovery && boundedProductReference) {
      currentIntent = "buyer_discovery";
      roleContext = "buyer";
      state = boundedReferenceRecovery === "ambiguous" ? "buyer_discovery_reference_ambiguous" : "buyer_catalog_item_expired";
      const body = boundedReferenceRecovery === "ambiguous"
        ? `Which option do you mean? Choose an option from 1 to ${boundedProductReference.options.length}.`
        : "That product reference is no longer current. Search again to get fresh in-stock options.";
      if (input.assistantGroundedResponseEnabled) {
        responseComposition = boundedReferenceRecovery === "ambiguous"
          ? composeGroundedWorkflowResponse({
              purpose: "selection_required",
              groundedFacts: [{
                source: "session",
                sourceId: boundedProductReference.outcomeId ?? "bounded_result_set",
                kind: "ambiguous_product_reference",
                value: { availableSelectionCount: boundedProductReference.options.length },
              }],
              recovery: "choose_current_option_or_search",
              nextStep: "choose_option_or_new_search",
              surface: "text",
              body,
            })
          : composeGroundedBuyerDiscoveryResponse({ purpose: "stale_reference", referenceType: "result_selection" });
      }
      outboundMessage = await insertOutboundWhatsAppMessage(
        transaction,
        session,
        provider,
        textInputPrompt(responseComposition?.body ?? body),
        now,
      );
    } else if (catalogueOverviewRequested) {
      const overview = await catalogueOverview(transaction, { now });
      // Looking around never disturbs unfinished work: an order awaiting payment, a checkout, an address step or any
      // other workflow stays exactly where it was, and only an idle buyer gets the highlights as pickable options.
      // Judged on the metadata as stored, before an explicit switch to buying would clear another workflow's draft.
      const selectable = isIdleForBuyerBrowse(session.state, activeMetadata);
      commerceState = previousCommerceState;
      if (selectable) {
        currentIntent = "buyer_discovery";
        roleContext = "buyer";
        state = "buyer_discovery_search";
        recommendations = rankBuyerRecommendations(overview.highlights);
        nextMetadata = { ...metadata, buyerDiscovery: { step: "results", recommendations } };
      } else {
        currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
        roleContext = session.roleContext;
        state = session.state;
        nextMetadata = activeMetadata;
      }
      catalogueOverviewShown = { productCount: overview.productCount, categoryCount: overview.categories.length, highlightCount: overview.highlights.length, selectable };
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(catalogueOverviewBody(overview, { selectable })), now);
    } else if ((routeNeedsClarification || isBroadBuyerRequestWithoutProduct) && !isSellerRegistration) {
      currentIntent = parsedIntent;
      roleContext = route.roleContext === "unknown" ? roleContextForUser(user) : route.roleContext;
      state = clarificationState(parsedIntent);
      const clarificationBody = missingRequiredConfirmation
        ? "Please confirm the action you want me to take."
        : checkedClarificationQuestion(route.clarificationQuestion, parsedIntent, plannedClarification, event.body);
      clarificationQuestionAsked = !missingRequiredConfirmation;
      // A category menu is offered only when something is listed, and the recorded composition says which was sent.
      const browseCatalogue = isCategoryBrowseRequest(event.body ?? "") ? await listedCatalogue(db, now) : undefined;
      const offersCategoryChoices = Boolean(browseCatalogue?.productCount);
      if (input.assistantGroundedResponseEnabled && parsedIntent === "buyer_discovery" && !missingRequiredConfirmation) {
        responseComposition = composeGroundedBuyerDiscoveryResponse({
          purpose: "clarification",
          question: clarificationBody,
          offersCategoryChoices,
        });
      }
      outboundMessage = await insertOutboundWhatsAppMessage(
        db,
        session,
        provider,
        parsedIntent === "buyer_discovery"
          ? buyerDiscoveryClarificationMessage(
              responseComposition?.body ?? clarificationBody,
              offersCategoryChoices ? browseCatalogue : undefined,
            )
          : clarificationMenuMessage(clarificationBody),
        now,
      );
    } else if (isSellerRegistration) {
      handledSellerWorkflow = "seller_registration";
      const registration = sellerWorkspaceStatusRead
        ? await sellerWorkspaceStatusReadReply(db, {
            appUrl: input.appUrl,
            plannedRead: readPlan,
            provider,
            session,
            groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
            now,
          })
        : await advanceSellerRegistration(db, {
            session,
            metadata,
            user,
            body: sellerForwardedMetaReference ? "Connect Existing Shop" : event.body,
            provider,
            handoffRequest: sellerHandoffRequested,
            verificationRequest: sellerProtectedHandoffAction,
            verificationConsentMissing: verificationFlowWithoutConsent,
            sensitiveIdentityMessage: hasSensitiveIdentityEvent(event),
            sourceEventId: event.eventId,
            verificationFlowId: input.verificationFlowId,
            flowTokenSecret: input.identityHashSecret,
            identityVerification: event.identityVerification,
            appUrl: input.appUrl,
            catalogImportEnabled: input.sellerCatalogImportEnabled === true,
            attentionEnabled: input.retentionSellerAttentionEnabled === true,
            payoutTransfersEnabled: input.payoutTransfersEnabled,
            now,
          });
      nextMetadata = registration.sellerRegistration ? { ...metadata, sellerRegistration: registration.sellerRegistration } : metadata;
      currentIntent = "seller_registration";
      roleContext = "seller";
      state = registration.state;
      outboundMessage = registration.outboundMessage;
      merchant = registration.merchant;
      store = registration.store;
      responseComposition = "responseComposition" in registration ? registration.responseComposition : undefined;
      const registrationExecution = (registration as { toolExecution?: ConversationToolExecution }).toolExecution;
      if (registrationExecution) completedToolExecutions.push(registrationExecution);
    } else if (isProductCreation) {
      handledSellerWorkflow = "product_creation";
      const creation = sellerProductReadMode
        ? await sellerProductReadReply(db, {
            plannedRead: readPlan,
            provider,
            session,
            groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
            now,
          })
        : await advanceProductCreation(db, {
        session,
        metadata,
        user,
        event,
        provider,
        appUrl: input.appUrl,
        aiProvider,
        uploadStorage: input.uploadStorage,
        now,
      });
      nextMetadata = creation.productCreation ? { ...metadata, productCreation: creation.productCreation } : metadata;
      currentIntent = "product_creation";
      roleContext = "seller";
      state = creation.state;
      outboundMessage = creation.outboundMessage;
      merchant = creation.merchant;
      store = creation.store;
      product = creation.product;
      variant = creation.variant;
      responseComposition = "responseComposition" in creation ? creation.responseComposition : undefined;
      const productExecution = (creation as { toolExecution?: ConversationToolExecution }).toolExecution;
      if (productExecution) completedToolExecutions.push(productExecution);
    } else if (isCreatorPayouts && knownCreator && knownPayoutUser) {
      const creatorPayouts = await advanceCreatorPayoutSummary(db, {
        appUrl: input.appUrl,
        creator: knownCreator,
        now,
        session,
        whatsappProvider: provider,
      });
      currentIntent = "seller_payouts";
      roleContext = "seller";
      state = creatorPayouts.state;
      outboundMessage = creatorPayouts.outboundMessage;
    } else if (isSellerPayouts) {
      handledSellerWorkflow = "seller_payouts";
      const sellerPayouts = await advanceSellerPayouts(db, {
        session,
        provider,
        appUrl: input.appUrl,
        plannedRead: readPlan,
        groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
        now,
      });
      currentIntent = "seller_payouts";
      roleContext = "seller";
      state = sellerPayouts.state;
      outboundMessage = sellerPayouts.outboundMessage;
      merchant = sellerPayouts.merchant;
      responseComposition = sellerPayouts.responseComposition;
    } else if (isSellerOrders) {
      handledSellerWorkflow = "seller_orders";
      const sellerOrders = await advanceSellerOrders(db, {
        session,
        metadata,
        user,
        appUrl: input.appUrl,
        body: sellerWorkflowReference?.request.operation === "resume" ? undefined : event.body,
        provider,
        logisticsProvider: input.logisticsProvider,
        logisticsDeliveryMode: input.logisticsDeliveryMode,
        traceId: `whatsapp:${event.eventId}`,
        stagingCommerceEnv: input.stagingCommerceEnv,
        plannedRead: sellerOrderReadMode ? readPlan : undefined,
        sellerOrderResume: sellerWorkflowReference?.request.workflow === "seller_orders" && sellerWorkflowReference.request.operation === "resume",
        groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
        now,
      });
      nextMetadata = { ...metadata, sellerOrders: sellerOrders.sellerOrders };
      currentIntent = "seller_orders";
      roleContext = "seller";
      state = sellerOrders.state;
      outboundMessage = sellerOrders.outboundMessage;
      merchant = sellerOrders.merchant;
      order = sellerOrders.order;
      responseComposition = sellerOrders.responseComposition;
      if (sellerOrders.toolExecution) completedToolExecutions.push(sellerOrders.toolExecution);
    } else if (isSellerCustomers) {
      handledSellerWorkflow = "seller_customers";
      const sellerCustomers = await advanceSellerCustomers(db, {
        session,
        metadata,
        user,
        body: sellerWorkflowReference?.request.operation === "resume" ? undefined : event.body,
        provider,
        sourceEventId: event.eventId,
        traceId: `whatsapp:${event.eventId}`,
        plannedRead: sellerCustomerReadMode ? readPlan : undefined,
        sellerCustomerResume: sellerWorkflowReference?.request.workflow === "seller_customers" && sellerWorkflowReference.request.operation === "resume",
        groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
        now,
      });
      nextMetadata = { ...metadata, sellerCustomers: sellerCustomers.sellerCustomers };
      currentIntent = "seller_customers";
      roleContext = "seller";
      state = sellerCustomers.state;
      outboundMessage = sellerCustomers.outboundMessage;
      merchant = sellerCustomers.merchant;
      responseComposition = sellerCustomers.responseComposition;
      if (sellerCustomers.toolExecution) completedToolExecutions.push(sellerCustomers.toolExecution);
    } else if (isOrderTracking) {
      const tracking = await advanceOrderTracking(db, {
        session,
        metadata,
        user,
        body: event.body,
        provider,
        providerMessageId: event.providerMessageId,
        appUrl: input.appUrl,
        event,
        uploadStorage: input.uploadStorage,
        plannedOrderStatus: readPlan.orderStatusContext,
        plannedBuyerOrders: readPlan.buyerOrderHistoryContext?.orders,
        orderLookupBlocker: readPlan.results.find((result) => result.tool === "get_order_status")?.blocker,
        groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
        orderRemedyChannelAdapter: selectedOrderRemedyChannelAdapter,
        now,
      });
      nextMetadata = tracking.buyerReturn === null
        ? { ...metadata, buyerReturn: undefined }
        : tracking.buyerReturn
          ? { ...metadata, buyerReturn: tracking.buyerReturn, ...(tracking.order ? { orderTracking: { orderNumber: tracking.order.orderNumber } } : {}) }
          : tracking.order
            ? { ...metadata, orderTracking: { orderNumber: tracking.order.orderNumber } }
            : metadata;
      currentIntent = "order_tracking";
      roleContext = "buyer";
      state = tracking.state;
      outboundMessage = tracking.outboundMessage;
      order = tracking.order;
      payment = tracking.payment;
      responseComposition = tracking.responseComposition;
      completedToolExecutions.push(...(tracking.toolExecutions ?? []));
    } else if (isBuyerDiscovery) {
      const discovery = await advanceBuyerDiscovery(db, {
        session,
        metadata,
        user,
        body: event.body,
        provider,
        paymentProvider: input.paymentProvider,
        paymentDeliveryMode: input.paymentDeliveryMode,
        logisticsProvider: input.logisticsProvider,
        automatedCommerceWritesEnabled: input.automatedCommerceWritesEnabled ?? true,
        stagingCommerceEnv: input.stagingCommerceEnv,
        appUrl: input.appUrl,
        event,
        metaCatalogId: input.metaCatalogId,
        addressFlowId: input.addressFlowId,
        paymentFlowId: input.paymentFlowId,
        buyerCheckoutFlowId: input.buyerCheckoutFlowId,
        buyerCheckoutFlowEnabled: input.buyerCheckoutFlowEnabled,
        retentionSavedIntentsEnabled: input.retentionSavedIntentsEnabled,
        retentionAlertsEnabled: input.retentionAlertsEnabled,
        savedRequestOffer: savedRequestsOpen,
        flowTokenSecret: input.identityHashSecret,
        uploadStorage: input.uploadStorage,
        conversationAction: route.action,
        selectionIndex: route.selectionIndex,
        commerceState,
        plannedRecommendations: plannedBuyerRecommendations,
        plannedExternalRecommendations,
        supplyDemandLedgerId: recordedSupply?.demand.id,
        plannedGroupDeals: readPlan.groupDealResults,
        deliveryQuoteBlocked: readPlan.results.some((result) => result.tool === "get_delivery_options" && result.status === "blocked"),
        structuredSearchRequested: conversationDecisionChangesSearch(decisionTrace),
        pickTurn,
        dialoguePolicyNotice,
        groundedResponseEnabled: Boolean(input.assistantGroundedResponseEnabled),
        acceptedSemanticDelta: decisionTrace.dialoguePolicyApplied ? decisionTrace.semanticDelta : undefined,
        readToolExecutions: readPlan.results,
        buyerSavedCartContext: readPlan.buyerSavedCartContext,
        buyerPendingCheckoutContext: readPlan.buyerPendingCheckoutContext,
        buyerPendingCheckoutChecked: Boolean(readPlan.buyerPendingCheckoutChecked),
        buyerSavedCartRecoverySource: boundedCartId ? "bounded_reference" : buyerSavedCartRecoveryId ? "cart_follow_up" : undefined,
        now,
      });
      nextMetadata = { ...metadata, buyerDiscovery: discovery.buyerDiscovery };
      currentIntent = "buyer_discovery";
      roleContext = "buyer";
      state = discovery.state;
      outboundMessage = discovery.outboundMessage;
      recommendations = discovery.recommendations;
      selectedRecommendation = discovery.selectedRecommendation;
      order = discovery.order;
      payment = discovery.payment;
      cart = discovery.cart;
      responseComposition = discovery.responseComposition;
      completedToolExecutions.push(...(discovery.toolExecutions ?? []));
    }

    if (!outboundMessage && preparedConversationalReply && !preparedConversationalReply.alongsideTask) {
      // A typed question about Neo or a goodbye that no handler answered still gets its reply rather than silence.
      outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(preparedConversationalReply.body), now);
      conversationalReplySent = true;
    } else if (outboundMessage && preparedConversationalReply?.alongsideTask && (preparedConversationalReply.source === "model" || asksAboutWebAccess(event.body ?? ""))) {
      // The question asked alongside the request gets its own answer after the request's reply. Only a model answer that
      // passed both checks, or Neo's own fixed answer about web access, is sent: the generic fallback line adds nothing.
      await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(preparedConversationalReply.body), now);
      conversationalReplySent = true;
    }

    const recoveringRefusal = previousSession && isDeniedSellerRead(previousSession.state);
    if (!outboundMessage && !turnChoices.messageIds.length && openTurn && session.automationStatus !== "paused"
      && !directReply && !command && !preparedConversationalReply && event.body?.trim()
      && plan.intent === "unknown" && plan.action === "none" && !plan.selectionIndex && !plan.requiredTools?.length) {
      let reply: string | undefined;
      if (recoveringRefusal) {
        reply = /^(?:(?:ok|okay)[, ]+)?(?:thanks|thank you)[.!]*$/i.test(event.body.trim())
          ? "You’re welcome!"
          : "Sorry, I misunderstood. Which activity did you want me to check?";
      } else if (activeMetadata.personalSalePrompt === "private" && personalRoute) {
        reply = "What would you like help with now?";
      } else if ((canRoutePrivateTurn || plan.conversationalAct === "none") && !savedRequestPrompt && leavesWorkflowsAlone(session, event.body, now)) {
        reply = "What would you like me to check? Please tell me a little more.";
      }
      if (reply) outboundMessage = await insertOutboundWhatsAppMessage(transaction, session, provider, textInputPrompt(reply), now);
    }

    if (handledSellerWorkflow && isDeniedSellerRead(state)) {
      handledSellerWorkflow = undefined;
      currentIntent = "unknown";
      roleContext = roleContextForUser(user);
      nextMetadata = metadata;
      commerceState = previousCommerceState;
    }
    // A look at the catalogue that kept unfinished work in place does not interrupt that work's goal either.
    const catalogueOverviewKeptWork = Boolean(catalogueOverviewShown && !catalogueOverviewShown.selectable);
    const toolExecutionResults = mergeConversationToolExecutions(readPlan, completedToolExecutions);
    const executedTools = toolExecutionResults.filter((result) => result.status === "executed").map((result) => result.tool);
    const toolValidation = validateRequiredTools(decisionTrace.requiredTools, executedTools);
    if (appliedBuyerGoalTerminalOperation) {
      await closeBuyerCommerceConversationGoals(transaction, {
        chatSessionId: session.id,
        messageEventId: messageId,
        operation: appliedBuyerGoalTerminalOperation,
        now,
      });
    }
    const openGoals = commerceEnabled ? await syncConversationGoals(transaction, {
      chatSessionId: session.id,
      actorUserId: user.id,
      messageEventId: messageId,
      trace: decisionTrace,
      toolExecutions: toolExecutionResults,
      context: { cartId: cart?.id, orderId: order?.id, paymentId: payment?.id },
      now,
    }) : [];
    commerceState = syncCommerceSessionState(commerceState, {
      recommendations,
      selected: selectedRecommendation,
      cartItems: cart?.items.map((item) => ({
        productId: item.productId,
        variantId: item.productVariantId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
      })),
      cartId: cart?.id,
      cartVersion: cart?.version,
      activeGoals: openGoals.map((goal) => ({ type: goal.type, status: goal.status === "cancelled" ? "pending" : goal.status, checkpoint: goal.checkpoint })),
      confirmedAction: order && payment ? `order_created:${order.orderNumber}` : undefined,
      now,
    });
    commerceState.focus = turnFocus.next;
    nextMetadata = commerceEnabled ? { ...nextMetadata, commerceState }
      : openedRecord || listedRecords ? { ...storedMetadata, turnContinuity: nextMetadata.turnContinuity } : storedMetadata;
    const plannerTurn = planned.plannerTurn;
    // What the planner decided this turn, so the next decision can read “that one” the same way.
    // Forwarded words are not the sender's, so they are never remembered as something they asked. Old lines are dropped.
    const remembered = rememberedTurns(storedMetadata, now);
    if (plannerTurn && !event.forwarded) nextMetadata = { ...nextMetadata, plannerTurns: { last: plannerTurn.last, at: now,
      lines: [...(remembered?.lines ?? []), plannerTurn.line].slice(-6) } };
    else if (plannerTurn || nextMetadata.plannerTurns) nextMetadata = { ...nextMetadata, plannerTurns: remembered };
    if (!commerceEnabled) {
      roleContext = "unknown";
      // A paused checkout must still accept its receipt after Commerce is switched back on.
      if (!isPrivacyRequest && !supportCase && (session.state.startsWith("buyer_") || session.state.startsWith("seller_")
        || hasActiveGreetingWorkflow(session, storedMetadata))) {
        state = session.state;
        currentIntent = chatIntentValue(session.currentIntent) ?? "unknown";
        roleContext = session.roleContext;
      }
    }
    const failureFlags = detectConversationFailures({
      body: event.body,
      confidence: plan.confidence,
      previousInboundBody,
      previousState: previousCommerceState,
      nextState: commerceState,
      requiresConfirmation: decisionTrace.requiresConfirmation,
      confirmationProvided: decisionTrace.confirmationProvided,
      confirmedAction: order && payment ? `order_created:${order.orderNumber}` : undefined,
      missingTools: toolValidation.missing,
    });
    if (supportCase && !failureFlags.includes("human_escalation")) failureFlags.push("human_escalation");
    if (plannerRecovery && !failureFlags.includes("model_error")) failureFlags.push("model_error");
    const buyerActionReplayEvidence = conversationBuyerActionReplayEvidence(completedToolExecutions);
    if (!actionReplayBinding && buyerActionReplayEvidence.length > 0) {
      const actionTools = buyerActionReplayEvidence.map((execution) => execution.tool).join(",");
      actionReplayBinding = createConversationActionReplayBinding({
        tool: "buyer_action_set",
        decisionId: decisionTrace.id,
        messageEventId: messageId,
        chatSessionId: session.id,
        sessionUserId: session.userId ?? user.id,
        actorUserId: user.id,
        subjectType: "user",
        subjectId: user.id,
        idempotencyKey: `buyer-action-set:${decisionTrace.id}`,
        resultIdentity: decisionTrace.id,
        resultStatus: "completed",
        resultReference: actionTools,
        result: buyerActionReplayEvidence,
      }, required(input.identityHashSecret, "Conversation action replay attestation key"));
    }
    const persistedToolTrace = {
      ...toolValidation,
      plan: readPlan.plan,
      results: toolExecutionResults,
      recommendationCount: recommendations?.length ?? 0,
      selectedVariantId: selectedRecommendation?.variantId,
      orderId: order?.id,
      paymentId: payment?.id,
      ...(greetingSource ? { greeting: { source: greetingSource, modelFailure: preparedGreeting?.failure ?? (preparedGreeting && greetingSource === "fallback" ? "state_changed" : undefined), modelLatencyMs: preparedGreeting?.latencyMs } } : {}),
      ...(preparedConversationalReply
        ? { conversationalReply: { kind: preparedConversationalReply.kind, used: conversationalReplySent, ...(preparedConversationalReply.alongsideTask ? { alongsideTask: true } : {}), source: preparedConversationalReply.source, modelFailure: preparedConversationalReply.failure, modelRejection: preparedConversationalReply.rejection, modelViolations: preparedConversationalReply.violations, redrafted: preparedConversationalReply.redrafted, modelLatencyMs: preparedConversationalReply.latencyMs, promptVersion: CONVERSATIONAL_REPLY_PROMPT_VERSION, checkPromptVersion: CONVERSATIONAL_REPLY_CHECK_PROMPT_VERSION, capabilityIds: chatCapabilities.map((capability) => capability.id) } }
        : {}),
      ...(answeredTurn ? { assistant: { tools: answeredTurn.toolsUsed, latencyMs: answeredTurn.latencyMs } } : {}),
      ...(preparedWebLookupReply
        ? { webLookup: { used: webLookupReplySent, provider: input.webLookupProvider?.name ?? "unconfigured", source: preparedWebLookupReply.source, reason: preparedWebLookupReply.reason, sourceCount: preparedWebLookupReply.sourceUrls.length, sourceUrls: preparedWebLookupReply.sourceUrls } }
        : {}),
      ...(catalogueOverviewShown
        ? { catalogueOverview: catalogueOverviewShown }
        : {}),
      ...(plannedClarification
        // The judged question and Neo's own fallback are kept so a replay applies the verdict only to that exact question.
        ? { clarificationCheck: { question: plannedClarification.question, fallback: clarificationQuestion(parsedIntent), asked: clarificationQuestionAsked, approved: plannedClarification.approved, failure: plannedClarification.failure, rejection: plannedClarification.rejection, violations: plannedClarification.violations, latencyMs: plannedClarification.latencyMs, checkPromptVersion: CONVERSATIONAL_REPLY_CHECK_PROMPT_VERSION } }
        : {}),
    };
    await insertConversationDecision(transaction, {
      trace: decisionTrace,
      chatSessionId: session.id,
      messageEventId: messageId,
      planner: conversationPlanner.name,
      primaryIntent: parsedIntent,
      confidence: plan.confidence,
      previousState: previousCommerceState,
      nextState: commerceState,
      toolResults: persistedToolTrace,
      responseComposition,
      failures: failureFlags,
      now,
    });
    await recordConversationReplayEnvelope(transaction, {
      decisionId: decisionTrace.id,
      chatSessionId: session.id,
      messageEventId: messageId,
      createdAt: now,
      versions: {
        applicationRelease: input.applicationRelease?.trim() || DEFAULT_APPLICATION_RELEASE,
        runtime: CONVERSATION_RUNTIME_VERSION,
        context: CONVERSATION_CONTEXT_SCHEMA_VERSION,
        stateSchema: session.stateSchemaVersion,
        plannerProvider: conversationPlanner.name,
        plannerModel: conversationPlanner.model ?? conversationPlanner.name,
        plannerPrompt: conversationPlanner.promptVersion ?? "unversioned",
        plannerSchema: conversationPlanner.schemaVersion ?? "unversioned",
        semanticSchema: decisionTrace.semanticDelta?.schemaVersion,
        dialoguePolicy: decisionTrace.dialoguePolicyVersion,
        toolRegistry: CONVERSATION_TOOL_REGISTRY_VERSION,
        responseComposer: responseComposition?.version,
      },
      context: {
        message: {
          body: event.body,
          messageType: event.messageType,
          hasMedia: Boolean(event.mediaUrl),
          referredProduct: Boolean(event.referredProduct),
          catalogueCart: Boolean(event.catalogOrder),
          flowType: event.flowResponse?.flow_type,
        },
        plannerInput: { ...plannerInput, openItems: undefined },
      },
      planner: {
        proposedOutput: { ...planned, openItem: undefined, savedRecord: undefined, plannerTurn: undefined, showSaved: undefined },
        effectiveOutput: { ...plan, openItem: undefined, savedRecord: undefined, plannerTurn: undefined, showSaved: undefined },
        providerResponseId: plan.providerResponseId,
      },
      decision: {
        primaryIntent: parsedIntent,
        confidence: plan.confidence,
        trace: decisionTrace,
        previousState: previousCommerceState,
        nextState: commerceState,
        failures: failureFlags,
      },
      tools: {
        compiledPlan: readPlan.plan,
        trace: persistedToolTrace,
        actionBinding: actionReplayBinding,
      },
      response: {
        state,
        composition: responseComposition,
        message: outboundMessage ? {
          messageType: outboundMessage.messageType,
          body: outboundMessage.body,
          hasMedia: Boolean(outboundMessage.mediaUrl),
        } : undefined,
      },
      metrics: {
        plannerLatencyMs,
        totalLatencyMs: elapsedMilliseconds(turnStartedAt),
        inputTokens: plan.providerUsage?.inputTokens,
        cachedInputTokens: plan.providerUsage?.cachedInputTokens,
        outputTokens: plan.providerUsage?.outputTokens,
        totalTokens: plan.providerUsage?.totalTokens,
      },
    });
    await recordConversationToolRuns(transaction, {
      chatSessionId: session.id,
      decisionId: decisionTrace.id,
      messageEventId: messageId,
      intents: decisionTrace.intents.map((intent) => intent.type),
      toolExecutions: toolExecutionResults,
      now,
    });
    if (commerceEnabled) await recordConversationShadowTurn(transaction, {
      chatSessionId: session.id,
      actorUserId: user.id,
      messageEventId: messageId,
      decisionId: decisionTrace.id,
      body: event.body ?? "",
      primaryIntent: decisionTrace.intents[0]?.type ?? "unknown",
      trace: decisionTrace,
      previousState: previousCommerceState,
      nextState: commerceState,
      toolExecutions: toolExecutionResults,
      responseState: state,
      confidence: plan.confidence,
      workflowIntent: parsedIntent,
      interruptsBuyerGoal: (explicitIntentSwitch && !catalogueOverviewKeptWork) || isGeneralHelp || supportCase?.automationScope === "conversation",
      goalOperation: appliedBuyerGoalTerminalOperation
        ?? (decisionTrace.dialoguePolicyApplied ? decisionTrace.semanticDelta?.goal.operation : undefined),
      boundedReferenceStatus: boundedProductReference?.status ?? boundedWorkflowReference?.status ?? buyerGoalTerminalReference?.status,
      dependentWorkflow: supportCase ? "support_handoff" : parsedIntent === "order_tracking" ? "order_tracking" : undefined,
      context: { cartId: cart?.id, orderId: order?.id, orderNumber: order?.orderNumber },
      now,
    });
    const recordableSellerWorkflow = handledSellerWorkflow
      && !sellerWorkflowResumeRejected
      && (!sellerWorkflowReference || sellerWorkflowReference.status === "resolved")
      ? handledSellerWorkflow
      : undefined;
    const sellerTarget = recordableSellerWorkflow === "seller_orders" && nextMetadata.sellerOrders?.selectedOrderId
      ? { type: "seller_order" as const, id: nextMetadata.sellerOrders.selectedOrderId, label: nextMetadata.sellerOrders.selectedOrderNumber }
      : recordableSellerWorkflow === "seller_customers" && nextMetadata.sellerCustomers?.selectedBuyerId
        ? { type: "seller_customer" as const, id: nextMetadata.sellerCustomers.selectedBuyerId }
        : undefined;
    if (commerceEnabled) await recordSellerWorkflowShadowTurn(transaction, {
      chatSessionId: session.id,
      actorUserId: user.id,
      messageEventId: messageId,
      workflow: recordableSellerWorkflow,
      operation: sellerWorkflowReference?.status === "resolved" ? sellerWorkflowReference.request.operation : undefined,
      goalId: sellerWorkflowReference?.status === "resolved" ? sellerWorkflowReference.goalId : undefined,
      checkpoint: state,
      checkpointData: sellerWorkflowCheckpointData(recordableSellerWorkflow, nextMetadata, merchant, store),
      merchantId: merchant?.id,
      target: sellerTarget,
      completed: recordableSellerWorkflow === "seller_registration"
        ? ["seller_workspace_ready", "seller_verification_complete"].includes(state)
        : recordableSellerWorkflow === "product_creation"
          ? nextMetadata.productCreation?.step === "completed"
          : recordableSellerWorkflow === "seller_orders"
            ? nextMetadata.sellerOrders?.step === "completed"
            : recordableSellerWorkflow === "seller_customers"
              ? ["sent", "completed"].includes(nextMetadata.sellerCustomers?.step ?? "")
              : false,
      interruptsSellerGoal: !handledSellerWorkflow && ((explicitIntentSwitch && !catalogueOverviewKeptWork) || isGeneralHelp || supportCase?.automationScope === "conversation"),
      now,
    });
    await transaction.execute(
      `UPDATE conversation_processing_failures
       SET resolved_at = $1
       WHERE provider = $2 AND provider_event_id = $3 AND resolved_at IS NULL`,
      [now, provider.name, event.eventId],
    );

    // The offer that was open when this turn arrived is cleared, so a later "2" or "the first one" cannot
    // pick a stale category. A list rendered during this turn has a new offer id and is kept.
    if (openCategoryOfferId && nextMetadata.presentation?.categoryBrowseOffer?.offerId === openCategoryOfferId) {
      nextMetadata = { ...nextMetadata, presentation: { ...nextMetadata.presentation, categoryBrowseOffer: undefined } };
    }
    // New bound choices are tied to the records this turn leaves selected; a used consequential one is retired.
    const shownBefore = storedMetadata.presentation;
    const used = boundChoice.kind === "matched" ? boundChoice : undefined;
    if (turnChoices.sent) {
      const { offer, messageId: choiceMessageId } = turnChoices.sent;
      // A greeting's Continue / Cancel does not replace the list or card it interrupts.
      const heldChoiceOffer = !pureGreetingRequested ? undefined
        : shownBefore?.choiceFromGreeting ? shownBefore.heldChoiceOffer : shownBefore?.choiceOffer;
      nextMetadata = { ...nextMetadata, presentation: { ...nextMetadata.presentation, choiceOffer: { ...offer, version: choiceSubjectVersion(nextMetadata, offer) }, choiceMessageId, choiceFromGreeting: pureGreetingRequested || undefined, heldChoiceOffer } };
    } else if (used?.retire) {
      nextMetadata = { ...nextMetadata, presentation: { ...nextMetadata.presentation, ...(used.offerId === shownBefore?.heldChoiceOffer?.offerId
        ? { heldChoiceOffer: undefined }
        : { choiceOffer: undefined, choiceMessageId: undefined }) } };
    }
    if (used?.tapped || shownBefore?.lastChoiceTap) {
      // The order this tap was about: the one its card showed, or the one it opened.
      const orderBefore = storedMetadata.sellerOrders?.selectedOrderId;
      const orderAfter = nextMetadata.sellerOrders?.selectedOrderId;
      const orderId = used?.orderCard ? orderBefore : orderAfter !== orderBefore ? orderAfter : undefined;
      const lastChoiceTap = used?.tapped
        ? { controlId: used.controlId, label: used.label, stateVersion: session.stateVersion + 1, at: now, messageIds: turnChoices.messageIds, ...(orderId ? { orderId, orderCard: await orderCardDigest(transaction, orderId) } : {}) }
        : undefined;
      nextMetadata = { ...nextMetadata, presentation: { ...nextMetadata.presentation, lastChoiceTap } };
    }
    const publication = nextMetadata.productCreation;
    const publicationToken = productPublicationToken(event.body);
    if (state === "product_creation_published" && publicationToken && publication?.productId && publication.variantId) {
      const lastPublication = { confirmation: publicationToken, productId: publication.productId, variantId: publication.variantId, messageIds: turnChoices.messageIds };
      nextMetadata = { ...nextMetadata, presentation: { ...nextMetadata.presentation, lastPublication } };
    }
    // Anything sent from here on would have no stored offer, so it keeps its own ids.
    turnChoices.sessionId = undefined;

    // An open sale outlives an interruption. Only saving, cancelling, replacing or its expiry closes it.
    // A removed message was never read, so it is not an interruption and the sale keeps waiting for whatever it asked.
    const openSale = storedMetadata.saleCancel;
    if (openSale?.draft && openSale.expiresAt > Date.parse(now) && !isWithheldMessage(event.body)
      && !cancelSale && !(followSale && draftEntry) && !startSale && privateReply?.prompt !== "private") {
      // Only a greeting, small talk, a reminder, a plain no to an unmade payment or asking what to cancel leaves the sale as the subject. After anything
      // else, including a question Neo asked, a loose change or a bare “cancel” may be about that instead.
      // An answer Neo looked something up for is a subject of its own.
      const smallTalk = assistantTurn
        ? webLookupReplySent && plan.intent === "unknown" && plan.conversationalAct === "chat" && !assistantTurn.toolsUsed.length
        : conversationalReplySent && Boolean(preparedConversationalReply) && !directReply && !preparedConversationalReply?.alongsideTask;
      const pauses = !(pureGreetingRequested || clarifyCancel || turnFocus.answeredBy === "reminder" || unprovenPayment || smallTalk);
      // The sale is no longer the last thing said, so a photo or a bare “yes” is not its answer.
      nextMetadata = { ...nextMetadata, saleCancel: { ...openSale, ...(pauses ? { paused: true } : {}) },
        personalSalePrompt: nextMetadata.personalSalePrompt === "private" ? undefined : nextMetadata.personalSalePrompt };
    }

    // No turn, whatever it was read as, leaves someone without a shop labelled as a seller.
    if (commerceEnabled && roleContext === "seller" && !ownsShop && !merchant) {
      roleContext = roleWithoutShop(user);
    }
    if (commerceEnabled && !user.roles.includes("buyer")
      && (isBuyerDiscovery || isOrderTracking || buyerOrderHistoryRequested || buyerReorderRequested || Boolean(savedIntentChoice))) {
      if (await becomesBuyer(transaction, user.id)) await addUserRole(transaction, user.id, "buyer");
      // A search or lookup that found nothing leaves no label either.
      else if (roleContext === "buyer" && (isOrderTracking ? !order : state === "buyer_discovery_no_results")) roleContext = "unknown";
    }
    if (storedMetadata.listingPrice || listingTurn.next) nextMetadata = { ...nextMetadata, listingPrice: listingTurn.next };
    const stateUpdate = await transaction.execute(
      `UPDATE chat_sessions
       SET user_id = $1, role_context = $2, current_intent = $3, state = $4, metadata_json = $5, last_message_at = $6,
         state_version = state_version + 1,
         latest_processed_event_id = COALESCE($7, latest_processed_event_id),
         latest_processed_occurred_at = COALESCE($8, latest_processed_occurred_at),
         latest_processed_sequence = COALESCE($9, latest_processed_sequence),
         latest_processed_receipt_order = COALESCE($10, latest_processed_receipt_order)
       WHERE id = $11 AND state_version = $12`,
      [user.id, roleContext, currentIntent, state, JSON.stringify(nextMetadata), now,
      input.inboxEvent?.id ?? null, input.inboxEvent?.occurredAt ?? null, input.inboxEvent?.providerSequence ?? null,
      input.inboxEvent?.receiptOrder ?? null, session.id, session.stateVersion],
    );
    if (Number(stateUpdate.changes) !== 1) throw new Error("Conversation state conflict; retry this inbox event.");

    const updatedSession = await getChatSession(transaction, session.id);
    const message = await getMessageEvent(transaction, messageId);
    const sessionLifecycleRecorder = createPlatformLifecycleRecorder(transaction, {
      traceId: input.inboxEvent ? `inbox:${input.inboxEvent.id}` : `whatsapp:${event.eventId}`,
      tenantId: input.inboxEvent?.tenantId ?? "neo",
      domain: input.inboxEvent?.domain ?? "commerce",
      sourceType: input.inboxEvent ? "inbox_event" : "whatsapp_event",
      sourceId: input.inboxEvent?.id ?? event.eventId,
      provider: provider.name,
      actorId: user.id,
      sessionId: updatedSession.id,
      executionId: decisionTrace.id,
    });
    await sessionLifecycleRecorder.record({
      eventKey: `whatsapp:${event.eventId}:conversation.executed`,
      stage: "tool",
      outcome: toolValidation.missing.length === 0 ? "completed" : "blocked",
      occurredAt: now,
      code: "conversation.executed",
      metadata: {
        decisionId: decisionTrace.id,
        requiredToolCount: decisionTrace.requiredTools.length,
        completedToolCount: completedToolExecutions.length,
        missingToolCount: toolValidation.missing.length,
        nonExecutedToolCount: toolExecutionResults.filter((execution) => execution.status !== "executed").length,
        ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}),
      },
    });
    await sessionLifecycleRecorder.record({
      eventKey: `whatsapp:${event.eventId}:conversation.user-visible`,
      stage: "response",
      outcome: outboundMessage ? "completed" : "blocked",
      occurredAt: now,
      code: outboundMessage ? "conversation.user_visible" : "conversation.user_visible_missing",
      durationMs: elapsedMilliseconds(turnStartedAt),
      metadata: {
        decisionId: decisionTrace.id,
        state: updatedSession.state,
        responseType: outboundMessage?.messageType,
        failureCount: failureFlags.length,
        ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}),
      },
    });
    return { session: updatedSession, message, duplicate: false, outboundMessage, merchant, store, product, variant, recommendations, selectedRecommendation, order, payment, privacyRequest, supportCase };
    }));
  } catch (error) {
    await keepUnfinishedUpload(db, error).catch(() => undefined);
    await recordConversationProcessingFailure(db, {
      provider: provider.name,
      providerEventId: event.eventId,
      planner: conversationPlanner.name,
      decision: decisionTrace,
      stateSnapshot: planningSession?.metadata ?? {},
      error,
      now,
    });
    await lifecycleRecorder.record({
      eventKey: `whatsapp:${event.eventId}:conversation.failed`,
      stage: "response",
      outcome: "failed",
      occurredAt: now,
      code: "conversation.failed",
      durationMs: elapsedMilliseconds(turnStartedAt),
      metadata: {
        decisionId: decisionTrace.id,
        errorType: error instanceof Error ? error.name : "Error",
        ...(input.scenarioId ? { scenarioId: input.scenarioId } : {}),
      },
    });
    throw error;
  }
}

export function rankBuyerRecommendations(results: CatalogueSearchResult[]): BuyerRecommendation[] {
  const top = results.slice(0, 3);
  const bestValueIndex = indexOfLowest(top, (result) => result.variant.price);
  const inStockIndex = indexOfHighest(top, (result) => result.availableForSale, bestValueIndex);

  return top.map((result, index) => ({
    label: index === bestValueIndex ? "Best value" : index === inStockIndex ? "In stock" : "Popular",
    productId: result.product.id,
    variantId: result.variant.id,
    storeId: result.storeId,
    merchantId: result.merchantId,
    title: result.product.title,
    variantName: result.variant.name,
    variantAttributes: result.variant.attributes,
    price: result.variant.price,
    availableForSale: result.availableForSale,
    storeName: result.storeName,
    merchantName: result.merchantName,
    merchantVerificationStatus: result.merchantVerificationStatus,
    imageUrl: optional(result.product.images[0]),
  }));
}

function externalBuyerRecommendation(offer: PersistedCommerceSupplyOffer): ExternalBuyerRecommendation {
  if (offer.availability === "unavailable" || offer.availability === "unknown" || offer.providerKind === "neo_native_seller") throw new Error("External recommendation requires a current external offer.");
  return {
    supplyOfferId: offer.id,
    providerLabel: offer.providerLabel,
    title: offer.title,
    attributes: offer.attributes,
    price: offer.price,
    availability: offer.availability,
    ...(offer.deliveryDays ? { deliveryDays: offer.deliveryDays } : {}),
    fetchedAt: offer.fetchedAt,
  };
}

async function retentionAwareBuyerRecommendations(
  db: AppDatabase,
  input: { buyerId: string; query: string; results: CatalogueSearchResult[]; enabled: boolean },
): Promise<BuyerRecommendation[]> {
  if (!input.enabled || !input.query.trim()) return rankBuyerRecommendations(input.results);
  const personalised = await rankPersonalisedDiscovery(db, {
    buyerId: input.buyerId,
    currentExplicitQuery: input.query,
    currentResults: input.results,
    enabled: true,
  });
  const reasons = new Map(personalised.map((entry) => [entry.result.variant.id, entry]));
  return rankBuyerRecommendations(personalised.map((entry) => entry.result)).map((recommendation) => {
    const reason = reasons.get(recommendation.variantId);
    return {
      ...recommendation,
      ...(reason ? { whySuggested: reason.why, forgettableSavedIntentIds: reason.forgettableSavedIntentIds } : {}),
    };
  });
}

async function buyerRecommendationForVariant(db: AppDatabase, variantId: string): Promise<BuyerRecommendation | undefined> {
  const result = await publishedCatalogueVariant(db, variantId);
  return result ? rankBuyerRecommendations([result])[0] : undefined;
}

async function selectedBuyerRecommendation(db: AppDatabase, discovery: BuyerDiscoveryMetadata | undefined): Promise<BuyerRecommendation | undefined> {
  if (!discovery?.selectedVariantId) return undefined;
  return discovery.recommendations?.find((recommendation) => recommendation.variantId === discovery.selectedVariantId)
    ?? await buyerRecommendationForVariant(db, discovery.selectedVariantId);
}

async function ensureBuyerOrderMilestoneNotification(
  db: AppDatabase,
  input: { order: OrderRecord; action: SellerOrderActionIntent; provider: WhatsAppProvider; appUrl?: string; now: string },
): Promise<MessageEventRecord | undefined> {
  const merchant = await getMerchant(db, input.order.merchantId);
  const buyer = await getUser(db, input.order.buyerId);
  if (digits(merchant.whatsappNumber) === digits(buyer.phoneNumber)) return undefined;
  const milestoneBodies: Partial<Record<SellerOrderActionIntent, string>> = {
    confirm_stock: `${merchant.businessName} accepted your order.`,
    mark_preparing: `${merchant.businessName} is preparing your order.`,
    mark_ready: "Your order is ready for dispatch.",
  };
  const body = milestoneBodies[input.action];
  if (!body) return undefined;
  const buyerSession = await latestWhatsAppDomainSession(db, buyer.phoneNumber, "commerce")
    ?? await getOrCreateWhatsAppSession(db, buyer.phoneNumber, input.now);
  if (await existingOutboundMessageByBody(db, buyerSession.id, body)) return undefined;
  await insertOrderProductImage(db, buyerSession, input.provider, input.order, input.appUrl, input.now);
  return await insertOutboundWhatsAppMessage(
    db,
    buyerSession,
    input.provider,
    interactiveButtons(body, [{ id: `Track order ${input.order.orderNumber}`, title: "View order" }]),
    input.now,
  );
}

export async function ensureWhatsAppShipmentMilestone(
  db: AppDatabase,
  input: { order: OrderRecord; shipmentStatus: string; provider: WhatsAppProvider; appUrl?: string; now?: string },
): Promise<MessageEventRecord | undefined> {
  const body = {
    picked_up: "Your order is on the way.",
    in_transit: "Your order is on the way.",
    delivered: "Your order has been delivered.\n\nHow would you rate it? Choose 1 to 5 stars, or get help.",
    failed: "Your delivery needs attention. We’re checking it now.",
    returned: "Your delivery needs attention. We’re checking it now.",
  }[input.shipmentStatus];
  if (!body) return undefined;
  const now = input.now ?? new Date().toISOString();
  const buyer = await getUser(db, input.order.buyerId);
  const buyerSession = await latestWhatsAppDomainSession(db, buyer.phoneNumber, "commerce")
    ?? await getOrCreateWhatsAppSession(db, buyer.phoneNumber, now);
  if (await existingOutboundMessageByBody(db, buyerSession.id, body)) return undefined;
  await insertOrderProductImage(db, buyerSession, input.provider, input.order, input.appUrl, now);
  const content = input.shipmentStatus === "delivered"
    ? interactiveList(body, "Review or get help", [
      {
        title: "Rate this order",
        rows: [5, 4, 3, 2, 1].map((rating) => ({
          id: `${rating} stars for ${input.order.orderNumber}`,
          title: `${rating} ${rating === 1 ? "star" : "stars"}`,
          description: rating === 5 ? "Excellent" : rating === 4 ? "Good" : rating === 3 ? "Okay" : rating === 2 ? "Poor" : "Very poor",
        })),
      },
      {
        title: "Order help",
        rows: [
          { id: `Track order ${input.order.orderNumber}`, title: "Track order" },
          { id: "Get help", title: "Get help" },
        ],
      },
    ])
    : interactiveButtons(body, [{ id: `Track order ${input.order.orderNumber}`, title: "Track order" }]);
  return await insertOutboundWhatsAppMessage(
    db,
    buyerSession,
    input.provider,
    content,
    now,
  );
}

export async function processWhatsAppPaymentWebhook(
  db: AppDatabase,
  input: {
    provider?: PaymentProvider;
    whatsappProvider?: WhatsAppProvider;
    payload: unknown;
  },
): Promise<{ payment: PaymentRecord; order: OrderRecord; duplicate: boolean; outboundMessage?: MessageEventRecord; sellerOutboundMessage?: MessageEventRecord }> {
  const result = await processPaymentWebhook(db, {
    provider: input.provider,
    payload: input.payload,
    notificationProvider: (input.whatsappProvider ?? mockWhatsAppProvider).name,
  });

  if (result.payment.status !== "confirmed" || result.order.status !== "paid") {
    return result;
  }

  const notifications = await ensureWhatsAppPaymentConfirmations(db, {
    order: result.order,
    payment: result.payment,
    provider: input.whatsappProvider ?? mockWhatsAppProvider,
  });

  return { ...result, ...notifications };
}

export async function processWhatsAppPaymentEvent(
  db: AppDatabase,
  input: { provider: PaymentProvider["name"]; event: PaymentWebhookEvent; whatsappProvider?: WhatsAppProvider; appUrl?: string },
): Promise<{ payment: PaymentRecord; order: OrderRecord; duplicate: boolean; outboundMessage?: MessageEventRecord; sellerOutboundMessage?: MessageEventRecord }> {
  const result = await processPaymentWebhookEvent(db, { provider: input.provider, event: input.event, notificationProvider: (input.whatsappProvider ?? mockWhatsAppProvider).name });
  if (result.payment.status !== "confirmed" || result.order.status !== "paid") return result;
  const notifications = await ensureWhatsAppPaymentConfirmations(db, {
    order: result.order,
    payment: result.payment,
    provider: input.whatsappProvider ?? mockWhatsAppProvider,
    appUrl: input.appUrl,
  });
  return { ...result, ...notifications };
}

async function ensureWhatsAppPaymentConfirmations(
  db: AppDatabase,
  input: {
    order: OrderRecord;
    payment: PaymentRecord;
    provider: WhatsAppProvider;
    appUrl?: string;
    logisticsProvider?: LogisticsProvider;
  },
): Promise<{ outboundMessage?: MessageEventRecord; sellerOutboundMessage?: MessageEventRecord }> {
  // An extra payment did not pay this order, so it must not be announced as the order's payment. The buyer gets its own message.
  if (input.order.paymentId !== input.payment.id) return {};
  const user = await getUser(db, input.order.buyerId);
  const merchant = await getMerchant(db, input.order.merchantId);
  const merchantOwner = await getUser(db, merchant.ownerUserId);
  const buyerBody = paymentConfirmationBody(input.order, input.payment);
  const sellerBody = sellerPaymentConfirmationBody(input.order, input.payment);
  const now = new Date().toISOString();
  let buyerMessage: MessageEventRecord | undefined;
  let sellerMessage: MessageEventRecord | undefined;

  const { session, sellerSession } = await db.transaction(async (transaction) => {
    const buyerChat = await latestWhatsAppDomainSession(transaction, user.phoneNumber, "commerce")
      ?? await getOrCreateWhatsAppSession(transaction, user.phoneNumber, now);
    const sellerSession = await latestWhatsAppDomainSession(transaction, merchant.whatsappNumber, "commerce")
      ?? await getOrCreateWhatsAppSession(transaction, merchant.whatsappNumber, now);
    // Both chats are locked in one order and the buyer's is read again, so what a message saved a moment ago is kept.
    // The new version makes a message that read the chat before this notice start again.
    await transaction.query("SELECT id FROM chat_sessions WHERE id = ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE", [[buyerChat.id, sellerSession.id]]);
    const session = await getChatSession(transaction, buyerChat.id);
    const metadata = readChatMetadata(session);
    const nextMetadata: ChatMetadata = {
      ...metadata,
      buyerDiscovery: {
        ...(metadata.buyerDiscovery ?? { step: "paid" }),
        step: "paid",
        orderId: input.order.id,
        orderNumber: input.order.orderNumber,
        paymentId: input.payment.id,
        paymentReference: input.payment.providerReference,
      },
    };

    await transaction.execute(
      `UPDATE chat_sessions
       SET user_id = $1, role_context = 'buyer', current_intent = 'buyer_discovery', state = 'buyer_order_paid',
           metadata_json = $2, last_message_at = $3, state_version = state_version + 1
       WHERE id = $4`,
      [user.id, JSON.stringify(nextMetadata), now, session.id],
    );
    await transaction.execute(
      `UPDATE chat_sessions
       SET user_id = $1, role_context = 'seller', current_intent = 'seller_orders', state = 'seller_order_paid',
           last_message_at = $2
       WHERE id = $3`,
      [merchantOwner.id, now, sellerSession.id],
    );

    return { session, sellerSession };
  });

  if (!await existingOutboundMessageByBody(db, session.id, buyerBody)) {
    await insertOrderProductImage(db, session, input.provider, input.order, input.appUrl, now);
    buyerMessage = await insertOutboundWhatsAppMessage(db, session, input.provider, buyerPaymentConfirmationMessage(buyerBody, input.order.orderNumber), now);
  }

  if (!await existingOutboundMessageByBody(db, sellerSession.id, sellerBody)) {
    await insertOrderProductImage(db, sellerSession, input.provider, input.order, input.appUrl, now);
    sellerMessage = await insertOutboundWhatsAppMessage(db, sellerSession, input.provider, sellerPaymentConfirmationMessage(sellerBody), now);
  }

  return { outboundMessage: buyerMessage, sellerOutboundMessage: sellerMessage };
}

async function sellerWorkspaceStatusReadReply(
  db: AppDatabase,
  input: {
    appUrl?: string;
    plannedRead: ConversationReadPlanResult;
    provider: WhatsAppProvider;
    session: ChatSessionRecord;
    groundedResponseEnabled: boolean;
    now: string;
  },
): Promise<{
  state: string;
  outboundMessage: MessageEventRecord;
  merchant?: MerchantRecord;
  store?: StoreRecord;
  sellerRegistration?: SellerRegistrationMetadata;
  responseComposition?: GroundedBuyerDiscoveryResponse;
}> {
  const execution = input.plannedRead.results.find((result) => result.tool === "get_seller_workspace_status");
  const context = input.plannedRead.sellerWorkspaceStatusContext;
  if (!context || execution?.status !== "executed") {
    const blocker = execution?.blocker ?? "verified_seller_workspace_required";
    const body = blocker.includes("reference")
      ? "I could not revalidate that seller setup checkpoint. I did not create a shop, start verification, or change any status. Ask me to check your current shop status again."
      : "I could not find an existing shop and store owned by this WhatsApp account. I did not create either one or start verification.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerWorkspaceStatusResponse({ purpose: blocker.includes("reference") ? "seller_workspace_stale" : "seller_workspace_access_denied", blocker, body })
      : undefined;
    return {
      state: blocker.includes("reference") ? "seller_registration_reference_expired" : "seller_workspace_access_denied",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
      responseComposition,
    };
  }
  const fact = context.fact;
  const sellerRegistration: SellerRegistrationMetadata = {
    step: "completed",
    merchantId: fact.merchantId,
    storeId: fact.storeId,
  };
  const body = sellerWorkspaceStatusBody(fact);
  const responseComposition = input.groundedResponseEnabled
    ? composeGroundedSellerWorkspaceStatusResponse({ purpose: "seller_workspace_status", fact, body })
    : undefined;
  const message = fact.protectedNextStep.available
    ? securePageMessage(responseComposition?.body ?? body, fact.verificationStatus === "pending" ? "Review securely" : "Verify securely", fact.protectedNextStep.destination!, input.appUrl)
    : textInputPrompt(responseComposition?.body ?? body);
  return {
    state: `seller_workspace_status_${fact.verificationStatus}`,
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, message, input.now),
    merchant: context.merchant,
    store: context.store,
    sellerRegistration,
    responseComposition,
  };
}

function sellerWorkspaceStatusBody(fact: SellerWorkspaceStatusToolFact): string {
  const status = fact.verificationStatus.replaceAll("_", " ");
  const operatingStatus = fact.merchantStatus === "active" && fact.storeStatus === "active"
    ? "active"
    : ["paused", "suspended"].includes(fact.merchantStatus) || ["paused", "suspended"].includes(fact.storeStatus)
      ? `not active (merchant: ${fact.merchantStatus}; store: ${fact.storeStatus})`
      : `still in setup (merchant: ${fact.merchantStatus}; store: ${fact.storeStatus})`;
  if (fact.protectedNextStep.available) {
    const next = fact.verificationStatus === "pending" ? "The protected verification page is available to review the current provider flow." : "The protected verification page is available if you choose to start or retry verification.";
    return `${fact.storeName} is ${operatingStatus}. Its current verification status is ${status}. ${next} Opening this status check did not start verification or change the shop.`;
  }
  const next = fact.protectedNextStep.reason === "already_verified"
    ? "No verification step is needed."
    : fact.protectedNextStep.reason === "verification_suspended"
      ? "Verification cannot be started from chat while the status is suspended."
      : "The protected verification step is unavailable while the workspace is inactive.";
  return `${fact.storeName} is ${operatingStatus}. Its current verification status is ${status}. ${next} This status check did not change the shop.`;
}

async function sellerProductReadReply(
  db: AppDatabase,
  input: {
    plannedRead: ConversationReadPlanResult;
    provider: WhatsAppProvider;
    session: ChatSessionRecord;
    groundedResponseEnabled: boolean;
    now: string;
  },
): Promise<{
  state: string;
  outboundMessage: MessageEventRecord;
  merchant?: MerchantRecord;
  store?: StoreRecord;
  productCreation?: ProductCreationMetadata;
  product?: ProductRecord;
  variant?: ProductVariantRecord;
  responseComposition?: GroundedBuyerDiscoveryResponse;
}> {
  const catalogueExecution = input.plannedRead.results.find((result) => result.tool === "list_seller_catalogue");
  const draftExecution = input.plannedRead.results.find((result) => result.tool === "get_seller_product_draft");
  const context = input.plannedRead.sellerProductContext;
  if (context?.catalogue && catalogueExecution?.status === "executed") {
    const fact = context.catalogue;
    const empty = fact.items.length === 0;
    const body = empty
      ? `${fact.store.name} has no product listings yet. This catalogue check did not create, update, publish, or remove anything.`
      : `${fact.store.name} has ${fact.summary.totalProducts} product listing${fact.summary.totalProducts === 1 ? "" : "s"}: ${fact.items.slice(0, 5).map((item) => `${item.title} (${item.status}, ${item.availableForSale} available)`).join("; ")}. This catalogue check did not change any listing or stock.`;
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerProductResponse({ purpose: empty ? "seller_catalogue_empty" : "seller_catalogue_list", fact, body })
      : undefined;
    return {
      state: empty ? "seller_catalogue_empty" : "seller_catalogue_list",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
      merchant: context.merchant,
      store: context.store,
      responseComposition,
    };
  }
  if (context?.draft && draftExecution?.status === "executed") {
    const fact = context.draft;
    const productCreation: ProductCreationMetadata = {
      step: fact.draft.step,
      checkpointId: fact.draft.checkpointId,
      title: fact.draft.title,
      category: fact.draft.category,
      description: fact.draft.description,
      price: fact.draft.price,
      stock: fact.draft.stock,
      imageUrl: fact.draft.imageUrl,
      pendingImageUrl: fact.draft.pendingImageUrl,
      publishConfirmationFor: fact.draft.publishConfirmationFor,
      productId: fact.persistedProductId,
      variantId: fact.persistedVariantId,
    };
    const body = fact.listingState === "ready_for_confirmation"
      ? `Resumed this draft after checking the current shop ownership. ${fact.draft.title} is ready for review at ₦${(fact.draft.price! / 100).toLocaleString("en-NG")} with stock ${fact.draft.stock}. Nothing has been published or changed.`
      : "Resumed this product listing after checking the current shop ownership. Send the product name, price, and stock. Nothing has been published or changed.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerProductResponse({ purpose: "seller_product_draft", fact, body })
      : undefined;
    const message = fact.draft.pendingImageUrl
      ? productPhotoReviewMessage(responseComposition?.body ?? body)
      : fact.listingState === "ready_for_confirmation"
      ? hasBoundProductPublishConfirmation(productCreation)
        ? productPublicationConfirmationMessage(requireProductCreationDraft(productCreation), responseComposition?.body ?? body)
        : productDraftConfirmationMessage(requireProductCreationDraft(productCreation), responseComposition?.body ?? body)
      : textInputPrompt(responseComposition?.body ?? body);
    return {
      state: fact.draft.pendingImageUrl ? "product_creation_photo_review" : fact.listingState === "ready_for_confirmation" ? "product_creation_confirm" : "product_creation_collect_details",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, message, input.now),
      merchant: context.merchant,
      store: context.store,
      productCreation,
      responseComposition,
    };
  }
  const execution = draftExecution ?? catalogueExecution;
  const blocker = execution?.blocker ?? "verified_seller_product_read_required";
  const merchantSystemUnavailable = blocker.startsWith("merchant_system:");
  const stale = blocker.includes("reference") || blocker.includes("checkpoint");
  const tool = draftExecution ? "get_seller_product_draft" as const : "list_seller_catalogue" as const;
  const body = merchantSystemUnavailable
    ? "I could not load current catalogue or inventory facts from the connected merchant system. I did not change a listing or stock. Try again when the provider is available."
    : stale
    ? "I could not revalidate that product draft checkpoint. I did not create, update, publish, or remove a product, change stock, or process media. Start the product listing again from the seller menu."
    : "I could not find an existing seller shop and store owned by this WhatsApp account. I did not create a workspace or change any catalogue data.";
  const responseComposition = input.groundedResponseEnabled
    ? composeGroundedSellerProductResponse({ purpose: stale ? "seller_product_stale" : "seller_product_access_denied", tool, blocker, body })
    : undefined;
  return {
    state: stale ? "product_creation_reference_expired" : "seller_product_access_denied",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
    responseComposition,
  };
}

function sellerProductCheckpointInput(data: Record<string, unknown> | undefined): SellerProductDraftCheckpointInput | undefined {
  const productCreation = productCreationCheckpoint(data);
  if (!productCreation) return undefined;
  return {
    merchantId: typeof data?.merchantId === "string" ? data.merchantId : undefined,
    storeId: typeof data?.storeId === "string" ? data.storeId : undefined,
    productCreation,
  };
}

async function advanceSellerPayouts(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    provider: WhatsAppProvider;
    appUrl?: string;
    plannedRead: ConversationReadPlanResult;
    groundedResponseEnabled: boolean;
    now: string;
  },
): Promise<{ state: string; outboundMessage: MessageEventRecord; merchant?: MerchantRecord; responseComposition?: GroundedBuyerDiscoveryResponse }> {
  return await sellerPayoutReadReply(db, input);
}

async function sellerPayoutReadReply(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    provider: WhatsAppProvider;
    appUrl?: string;
    plannedRead: ConversationReadPlanResult;
    groundedResponseEnabled: boolean;
    now: string;
  },
): Promise<{ state: string; outboundMessage: MessageEventRecord; merchant?: MerchantRecord; responseComposition?: GroundedBuyerDiscoveryResponse }> {
  const result = input.plannedRead.results.find((item) => item.tool === "get_seller_payout_summary");
  const context = input.plannedRead.sellerPayoutContext;
  if (!context || result?.status !== "executed") {
    const blocker = result?.blocker ?? "seller_payout_read_unavailable";
    const stale = blocker === "seller_payout_reference_stale" || blocker === "seller_payout_reference_missing";
    const body = stale
      ? "That seller payout reference is no longer current. Start a fresh payout summary from the seller menu. I did not start verification, change a payout account, queue a transfer, reconcile a provider, or move money."
      : "I can’t access payout details for this account. No money was moved.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerPayoutResponse({ purpose: stale ? "seller_payout_stale" : "seller_payout_access_denied", blocker, body })
      : undefined;
    return {
      state: stale ? "seller_payouts_reference_expired" : "seller_payouts_access_denied",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
      responseComposition,
    };
  }

  const fact = context.summary;
  const totals = ["pending", "eligible", "held", "processing", "paid", "failed"]
    .map((status) => ({ status, amount: fact.totals[status as keyof typeof fact.totals] ?? 0 }))
    .filter((item) => item.amount > 0)
    .map((item) => `${titleCase(item.status)} ${formatNaira(item.amount)}`)
    .join(" · ");
  const empty = fact.itemCount === 0 && fact.heldBalance === 0 && fact.availableBalance === 0;
  const transferUpdate = fact.latestTransfer
    ? fact.latestTransfer.status === "checking"
      ? "We’re checking this payout. Don’t request it again."
      : fact.latestTransfer.status === "paid"
        ? "Payout completed."
        : fact.latestTransfer.status === "submitted"
          ? "Payout submitted. Don’t request it again while it is waiting for provider processing."
          : fact.latestTransfer.status === "reversed"
            ? "This payout was reversed before provider delivery."
            : "This payout failed. Open its status before requesting another transfer."
    : undefined;
  const body = empty
    ? `Estimated net payout summary: no persisted payout items or settlement balance. ${fact.eligibilityReason} Continue in the protected flow for account-name confirmation, recipient version and cooling checks, eligibility, kill switch, provider evidence, reconciliation, and ledger controls. This read did not start verification, change an account or recipient, queue a transfer, contact a provider, or move money. Sandbox evidence is never live money movement.`
    : `${transferUpdate ? `${transferUpdate} ` : ""}You have ${formatSellerNaira(fact.availableBalance)} available for payout and ${formatSellerNaira(fact.heldBalance)} on hold.${fact.waitingReason ? ` ${fact.waitingReason}` : ""}${totals ? ` Recorded statuses: ${totals}.` : ""} ${fact.eligibilityReason} Continue in the protected flow for account-name confirmation, recipient version and cooling checks, eligibility, kill switch, provider evidence, reconciliation, and ledger controls. This read did not start verification, change an account or recipient, queue a transfer, contact a provider, or prove funds moved. Sandbox evidence is never live money movement.`;
  const purpose = empty ? "seller_payouts_empty" as const : "seller_payout_summary" as const;
  const responseComposition = input.groundedResponseEnabled
    ? composeGroundedSellerPayoutResponse({ purpose, fact, body })
    : undefined;
  const destination = fact.protectedDestination;
  return {
    state: empty ? "seller_payouts_empty" : "seller_payouts_summary",
    outboundMessage: await insertOutboundWhatsAppMessage(
      db,
      input.session,
      input.provider,
      securePageMessage(responseComposition?.body ?? body, fact.eligibilityStatus === "eligible" ? "Open payouts" : "Review payout setup", destination, input.appUrl),
      input.now,
    ),
    merchant: context.merchant,
    responseComposition,
  };
}

async function sellerPayoutSummaryFact(
  db: AppDatabase,
  merchant: MerchantRecord,
): Promise<Omit<SellerPayoutSummaryToolFact, "authorization">> {
  const snapshot = await merchantPayoutReadSnapshot(db, merchant.id);
  const eligibility = await payoutEligibilityForOwner(db, "merchant", merchant.id);
  const latestTransfer = (await payoutTransferAttemptsForOwner(db, "merchant", merchant.id))[0];
  const eligibilityStatus = eligibility?.status ?? "not_started";
  const eligible = eligibilityStatus === "eligible";
  return {
    ...snapshot,
    eligibilityStatus,
    eligibilityReason: eligibility?.reason ?? "Payout verification has not started.",
    ...(eligibility?.coolingUntil ? { coolingUntil: eligibility.coolingUntil } : {}),
    ...(latestTransfer ? {
      latestTransfer: {
        attemptId: latestTransfer.id,
        amount: latestTransfer.amount,
        status: latestTransfer.status === "queued"
          ? "submitted" as const
          : latestTransfer.status === "processing" || latestTransfer.status === "reconciling"
            ? "checking" as const
            : latestTransfer.status === "cancelled"
              ? "reversed" as const
              : latestTransfer.status,
        updatedAt: latestTransfer.updatedAt,
      },
    } : {}),
    readiness: eligible
      ? snapshot.availableBalance > 0 ? "protected_review_required" : "no_released_balance"
      : "verification_required",
    protectedDestination: eligible ? "/seller/payouts" : "/seller/payout-verification",
    protectedBoundary: {
      bankNameResolutionIsVerification: false,
      accountNumberDisclosure: "last4_only",
      explicitConfirmationRequired: true,
      recipientVersionRequired: true,
      coolingPeriodEnforced: true,
      payoutEligibilityRequired: true,
      ledgerBalanceRequired: true,
      killSwitchRequired: true,
      providerSuccessRequired: true,
      ambiguousOutcomeRequiresReconciliation: true,
      sandboxSuccessIsLive: false,
      chatCanQueueTransfer: false,
      moneyMoved: false,
    },
  };
}

async function advanceCreatorPayoutSummary(
  db: AppDatabase,
  input: {
    appUrl?: string;
    creator: CreatorRecord;
    now: string;
    session: ChatSessionRecord;
    whatsappProvider: WhatsAppProvider;
  },
): Promise<{ state: string; outboundMessage: MessageEventRecord }> {
  const payouts = await creatorPayoutsForCreator(db, input.creator.id);
  const eligibility = await payoutEligibilityForOwner(db, "creator", input.creator.id);
  const attempts = await payoutTransferAttemptsForOwner(db, "creator", input.creator.id);
  const eligible = eligibility?.status === "eligible";
  const totals = payouts.reduce<Record<string, number>>((summary, payout) => {
    summary[payout.status] = (summary[payout.status] ?? 0) + payout.amount;
    return summary;
  }, {});
  const statusSummary = Object.entries(totals)
    .filter(([, amount]) => amount > 0)
    .map(([status, amount]) => `${titleCase(status)} ${formatSellerNaira(amount)}`)
    .join(" · ");
  const latestAttempt = attempts[0];
  const body = [
    payouts.length
      ? `Creator earnings: ${statusSummary}.`
      : "Creator earnings: no recorded commission payouts yet.",
    latestAttempt ? `Latest transfer: ${formatSellerNaira(latestAttempt.amount)} · ${statusLabel(latestAttempt.status)}.` : "No payout transfer has been requested.",
    eligibility?.reason ?? "Creator payout verification has not started.",
    eligible
      ? "Open the protected review only when you are ready to confirm a payout. Neo will keep transfer and provider-confirmed status updates here in WhatsApp."
      : "Set up the protected payout recipient before requesting a transfer. Verification does not move money.",
    "Never send bank details, BVN, NIN, PINs or OTPs in chat.",
  ].join("\n");
  return {
    state: payouts.length ? "creator_payouts_summary" : eligible ? "creator_payouts_empty" : "creator_payout_verification_required",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.whatsappProvider, securePageMessage(body, eligible ? "Open creator payouts" : "Set up creator payouts", eligible ? "/creator/payouts" : "/creator/payout-verification", input.appUrl), input.now),
  };
}

async function advanceSellerOrders(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    metadata: ChatMetadata;
    user: UserRecord;
    appUrl?: string;
    body: string | undefined;
    provider: WhatsAppProvider;
    logisticsProvider?: LogisticsProvider;
    logisticsDeliveryMode?: DeliveryMode;
    traceId?: string;
    plannedRead?: ConversationReadPlanResult;
    sellerOrderResume?: boolean;
    stagingCommerceEnv?: RuntimeEnv;
    groundedResponseEnabled?: boolean;
    now: string;
  },
): Promise<{
  sellerOrders: SellerOrdersMetadata;
  state: string;
  outboundMessage: MessageEventRecord;
  merchant?: MerchantRecord;
  order?: OrderRecord;
  responseComposition?: GroundedBuyerDiscoveryResponse;
  toolExecution?: ConversationToolExecution;
}> {
  if (input.plannedRead) {
    return await sellerOrderReadReply(db, input, input.plannedRead);
  }
  const merchant = await existingSellerMerchant(db, input.user);
  const answer = optional(input.body);

  const existing = input.metadata.sellerOrders;

  if (!existing || isSellerOrderListRequest(answer)) {
    return sellerOrderListReply(db, input, merchant);
  }

  if (existing.step === "list" && answer) {
    const order = await sellerOrderFromSelection(db, merchant.id, existing, answer);

    if (order) {
      return sellerOrderSelectedReply(db, input, merchant, order);
    }

    return {
      sellerOrders: existing,
      state: "seller_orders_list",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerOrdersRecoveryMessage(), input.now),
      merchant,
    };
  }

  if (existing.step === "selected" && existing.selectedOrderId && !answer) {
    try {
      const order = await getOrder(db, existing.selectedOrderId);
      if (order.merchantId === merchant.id && nextSellerOrderAction(order, await latestPendingShipmentQuote(db, order.id))) {
        return sellerOrderSelectedReply(db, input, merchant, order, "Resumed after checking the current order state.");
      }
    } catch {
      // Fall back to the live merchant-scoped work list.
    }
    return sellerOrderListReply(db, input, merchant);
  }

  if (existing.step === "selected" && existing.selectedOrderId && answer) {
    const order = await getOrder(db, existing.selectedOrderId);
    if (order.merchantId !== merchant.id) return sellerOrderListReply(db, input, merchant);
    const nextAction = nextSellerOrderAction(order, await latestPendingShipmentQuote(db, order.id));
    const acceptance = existing.acceptanceConfirmation;
    const dispatchConfirmation = existing.dispatchConfirmation;
    let action = sellerOrderActionFromReply(answer);

    if (acceptance) {
      const bindingIsCurrent = acceptance.orderId === order.id
        && acceptance.orderNumber === order.orderNumber
        && acceptance.expectedStatus === order.status
        && acceptance.pickupAddressId === merchant.pickupAddressId
        && nextAction?.intent === "confirm_stock";
      if (!bindingIsCurrent) {
        return sellerOrderSelectedReply(
          db,
          input,
          merchant,
          order,
          "That acceptance confirmation is stale because the order changed. Nothing was accepted. Review the current order.",
        );
      }
      if (isBoundSellerOrderAcceptanceCancellation(answer, acceptance)) {
        return sellerOrderSelectedReply(db, input, merchant, order, "Not accepted. The order is still waiting for your decision.");
      }
      if (answer.trim().toLowerCase() === "update handoff") {
        const challenge = await createSellerAuthChallenge(db, input.user.phoneNumber);
        const { acceptanceConfirmation: _acceptanceConfirmation, ...withoutAcceptance } = existing;
        return {
          sellerOrders: withoutAcceptance,
          state: "seller_order_handoff_update",
          outboundMessage: await insertOrderContextMessage(db, input, order, securePageMessage(
            `Current acceptance review for ${sellerOrderName(order)} is paused. Update the private courier handoff point, then return and choose Accept order again so Neo can show the current point before confirmation.`,
            "Update handoff",
            sellerVerifyPath(challenge, { returnTo: "/seller/handoff" }),
            input.appUrl,
          )),
          merchant,
          order,
        };
      }
      if (isBoundSellerOrderAcceptanceConfirmation(answer, acceptance)) {
        action = "confirm_stock";
      } else {
        return {
          sellerOrders: existing,
          state: "seller_order_acceptance_confirmation",
          outboundMessage: await insertOrderContextMessage(
            db,
            input,
            order,
            await sellerOrderAcceptanceConfirmationMessage(db, merchant, order, acceptance.token, "Use Confirm acceptance, Update handoff, or Not now below. Nothing was accepted."),
          ),
          merchant,
          order,
        };
      }
    } else if (action === "confirm_stock" && nextAction?.intent === "confirm_stock") {
      if (!merchant.pickupAddressId) {
        const challenge = await createSellerAuthChallenge(db, input.user.phoneNumber);
        return {
          sellerOrders: existing,
          state: "seller_order_handoff_required",
          outboundMessage: await insertOrderContextMessage(
            db,
            input,
            order,
            securePageMessage(
              `Before accepting ${sellerOrderName(order)}, add a private courier handoff point. It can be a home, workspace, warehouse, agreed rider pickup point, or drop-off point. Buyers will not see it as a public shop address.`,
              "Add handoff point",
              sellerVerifyPath(challenge, { returnTo: await issueSellerHandoffPath(db, { merchantId: merchant.id, orderId: order.id, now: input.now }) }),
              input.appUrl,
            ),
          ),
          merchant,
          order,
        };
      }
      const acceptanceConfirmation: NonNullable<SellerOrdersMetadata["acceptanceConfirmation"]> = {
        token: randomUUID(),
        orderId: order.id,
        orderNumber: order.orderNumber,
        expectedStatus: "paid",
        pickupAddressId: merchant.pickupAddressId,
      };
      return {
        sellerOrders: { ...existing, acceptanceConfirmation },
        state: "seller_order_acceptance_confirmation",
        outboundMessage: await insertOrderContextMessage(
          db,
          input,
          order,
          await sellerOrderAcceptanceConfirmationMessage(db, merchant, order, acceptanceConfirmation.token),
        ),
        merchant,
        order,
      };
    }

    const currentQuote = await latestPendingShipmentQuote(db, order.id);
    const currentBooking = currentQuote ? await shipmentBookingStateForQuote(db, currentQuote.id) : undefined;
    if (currentBooking && ["pending", "processing", "retry", "reconciling"].includes(currentBooking.status)) {
      return sellerOrderSelectedReply(db, input, merchant, order, "We’re checking this delivery. Don’t book it again.");
    }
    if (dispatchConfirmation) {
      const bindingIsCurrent = dispatchConfirmation.orderId === order.id
        && dispatchConfirmation.orderNumber === order.orderNumber
        && dispatchConfirmation.expectedStatus === order.status
        && currentQuote?.id === dispatchConfirmation.quoteId
        && currentQuote.updatedAt === dispatchConfirmation.quoteUpdatedAt
        && nextAction?.intent === "confirm_dispatch";
      if (!bindingIsCurrent || !currentQuote) {
        return sellerOrderSelectedReply(
          db,
          input,
          merchant,
          order,
          "That dispatch confirmation is stale because the order or quote changed. Nothing was dispatched. Review the current delivery details.",
        );
      }
      if (isBoundSellerOrderDispatchCancellation(answer, dispatchConfirmation)) {
        return sellerOrderSelectedReply(db, input, merchant, order, "Dispatch not confirmed. The order is still ready for your decision.");
      }
      if (isBoundSellerOrderDispatchConfirmation(answer, dispatchConfirmation)) {
        action = "confirm_dispatch";
      } else {
        return {
          sellerOrders: existing,
          state: "seller_order_dispatch_confirmation",
          outboundMessage: await insertOrderContextMessage(
            db,
            input,
            order,
            await sellerOrderDispatchConfirmationMessage(db, order, currentQuote, dispatchConfirmation.token, "Use Confirm dispatch or Get help below. Nothing was dispatched."),
          ),
          merchant,
          order,
        };
      }
    } else if (action === "confirm_dispatch" && nextAction?.intent === "confirm_dispatch" && currentQuote) {
      const confirmation: NonNullable<SellerOrdersMetadata["dispatchConfirmation"]> = {
        token: randomUUID(),
        orderId: order.id,
        orderNumber: order.orderNumber,
        expectedStatus: "ready_for_dispatch",
        quoteId: currentQuote.id,
        quoteUpdatedAt: currentQuote.updatedAt,
      };
      return {
        sellerOrders: { ...existing, dispatchConfirmation: confirmation },
        state: "seller_order_dispatch_confirmation",
        outboundMessage: await insertOrderContextMessage(
          db,
          input,
          order,
          await sellerOrderDispatchConfirmationMessage(db, order, currentQuote, confirmation.token),
        ),
        merchant,
        order,
      };
    }

    if (!action || !nextAction || action !== nextAction.intent) {
      return sellerOrderSelectedReply(db, input, merchant, order, "Use the button for the next order action, or send 'orders' to see other orders.");
    }

    if (action === "request_dispatch" && !canRequestSellerDispatch(merchant, order)) {
      return sellerOrderSelectedReply(db, input, merchant, order, sellerDispatchBlockedCopy(merchant, order));
    }

    const pendingQuote = currentQuote;
    const result = await executeSellerOrderFulfilmentAction(db, {
      actorUserId: input.user.id,
      merchantId: merchant.id,
      orderId: order.id,
      action,
      expectedOrderStatus: order.status,
      ...(action === "confirm_dispatch" && pendingQuote ? { expectedQuoteId: pendingQuote.id } : {}),
      idempotencyKey: `seller-order:${order.id}:${action}:${order.status}:${pendingQuote?.id ?? "none"}`,
      stagingCommerceEnv: input.stagingCommerceEnv,
      logisticsProvider: input.logisticsProvider,
      logisticsDeliveryMode: input.logisticsDeliveryMode,
      traceId: input.traceId,
    });
    await ensureBuyerOrderMilestoneNotification(db, { order: result.order, action, provider: input.provider, appUrl: input.appUrl, now: input.now });
    const reply = await sellerOrderActionReply(db, input, merchant, result.order, action, result.fact);
    const body = await sellerOrderActionBody(db, result.order, action, result.fact);
    return {
      ...reply,
      responseComposition: composeGroundedSellerActionResponse({ purpose: "seller_order_action_completed", tool: `seller_order_${action}`, fact: result.fact, body }),
      toolExecution: { tool: `seller_order_${action}`, status: "executed", result: result.fact, evidence: { receiptId: result.receiptId } },
    };
  }

  return sellerOrderListReply(db, input, merchant);
}

async function sellerOrderReadReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; metadata: ChatMetadata; provider: WhatsAppProvider; appUrl?: string; now: string; groundedResponseEnabled?: boolean; sellerOrderResume?: boolean },
  readPlan: ConversationReadPlanResult,
): Promise<{
  sellerOrders: SellerOrdersMetadata;
  state: string;
  outboundMessage: MessageEventRecord;
  merchant?: MerchantRecord;
  order?: OrderRecord;
  responseComposition?: GroundedBuyerDiscoveryResponse;
}> {
  const listExecution = readPlan.results.find((result) => result.tool === "list_seller_orders");
  const detailExecution = readPlan.results.find((result) => result.tool === "get_seller_order");
  const context = readPlan.sellerOrderContext;
  if (context?.list && listExecution?.status === "executed") {
    if (context.list.providerGrounded) {
      const sales = context.list.salesSummary;
      const body = sales
        ? `Today in ${sales.providerSource.providerId}: ${sales.orderCount} order${sales.orderCount === 1 ? "" : "s"}, ${sales.itemCount} item${sales.itemCount === 1 ? "" : "s"}, ₦${(sales.gross / 100).toLocaleString("en-NG")} gross. Observed ${sales.providerSource.observedAt}; current until ${sales.providerSource.freshUntil}. This read made no changes.`
        : context.list.orders.length === 0
          ? "The connected merchant system has no current unpaid orders. This read made no changes."
          : `Current unpaid provider orders: ${context.list.orders.slice(0, 5).map((order) => `${order.orderNumber} · ${order.itemTitle} · ₦${(order.total / 100).toLocaleString("en-NG")} · current until ${order.providerSource?.freshUntil ?? "the provider freshness deadline"}`).join("; ")}. This read made no changes.`;
      return {
        sellerOrders: { step: "completed" },
        state: sales ? "seller_provider_sales_today" : "seller_provider_unpaid_orders",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(body), input.now),
        merchant: context.merchant,
      };
    }
    const empty = context.list.orders.length === 0;
    const body = empty
      ? "You have no orders waiting for seller action right now."
      : "These orders need your action. Choose one to review.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerOrderResponse({ purpose: empty ? "seller_orders_empty" : "seller_order_list", fact: context.list, body })
      : undefined;
    return {
      sellerOrders: empty ? { step: "completed" } : { step: "list", orderIds: context.list.orders.map((order) => order.orderId) },
      state: empty ? "seller_orders_empty" : "seller_orders_list",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        empty ? textInputPrompt(responseComposition?.body ?? body) : sellerOrderFactListMessage(context.list, responseComposition?.body ?? body),
        input.now,
      ),
      merchant: context.merchant,
      responseComposition,
    };
  }
  if (context?.detail && detailExecution?.status === "executed") {
    const detailBody = sellerOrderFactDetailBody(context.detail, input.sellerOrderResume ? "Resumed after checking the current order state." : undefined);
    const acceptanceConfirmation = input.metadata.sellerOrders?.acceptanceConfirmation;
    const canResumeAcceptance = Boolean(acceptanceConfirmation
      && acceptanceConfirmation.orderId === context.detail.orderId
      && acceptanceConfirmation.orderNumber === context.detail.orderNumber
      && acceptanceConfirmation.expectedStatus === context.detail.orderStatus
      && acceptanceConfirmation.pickupAddressId === context.merchant.pickupAddressId
      && context.detail.nextAction === "confirm_stock"
      && context.order);
    const dispatchConfirmation = input.metadata.sellerOrders?.dispatchConfirmation;
    const currentQuote = context.order ? await latestPendingShipmentQuote(db, context.order.id) : undefined;
    const currentBooking = currentQuote ? await shipmentBookingStateForQuote(db, currentQuote.id) : undefined;
    const canResumeDispatch = Boolean(dispatchConfirmation
      && dispatchConfirmation.orderId === context.detail.orderId
      && dispatchConfirmation.orderNumber === context.detail.orderNumber
      && dispatchConfirmation.expectedStatus === context.detail.orderStatus
      && dispatchConfirmation.quoteId === currentQuote?.id
      && dispatchConfirmation.quoteUpdatedAt === currentQuote?.updatedAt
      && context.detail.nextAction === "confirm_dispatch"
      && context.order
      && currentQuote
      && !currentBooking);
    const presentedBody = currentBooking && ["pending", "processing", "retry", "reconciling"].includes(currentBooking.status)
      ? `${context.detail.itemTitle} · ${formatNaira(context.detail.total)}.\nWe’re checking this delivery. Don’t book it again.`
      : detailBody;
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerOrderResponse({ purpose: "seller_order_detail", fact: context.detail, body: presentedBody })
      : undefined;
    return {
      sellerOrders: {
        step: "selected",
        selectedOrderId: context.detail.orderId,
        selectedOrderNumber: context.detail.orderNumber,
        ...(canResumeAcceptance ? { acceptanceConfirmation } : {}),
        ...(canResumeDispatch ? { dispatchConfirmation } : {}),
      },
      state: canResumeAcceptance ? "seller_order_acceptance_confirmation" : canResumeDispatch ? "seller_order_dispatch_confirmation" : "seller_orders_selected",
      outboundMessage: context.order ? await insertOrderContextMessage(
        db,
        input,
        context.order,
        canResumeAcceptance
          ? await sellerOrderAcceptanceConfirmationMessage(db, context.merchant, context.order!, acceptanceConfirmation!.token, responseComposition?.body ?? detailBody)
          : canResumeDispatch
            ? await sellerOrderDispatchConfirmationMessage(db, context.order!, currentQuote!, dispatchConfirmation!.token, responseComposition?.body ?? detailBody)
          : currentBooking && ["pending", "processing", "retry", "reconciling"].includes(currentBooking.status)
            ? interactiveButtons(responseComposition?.body ?? presentedBody, [
                { id: "View tracking", title: "View tracking" },
                { id: "Get help", title: "Get help" },
              ])
            : sellerOrderFactDetailMessage(context.detail, responseComposition?.body ?? presentedBody),
      ) : await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerOrderFactDetailMessage(context.detail, responseComposition?.body ?? presentedBody), input.now),
      merchant: context.merchant,
      order: context.order,
      responseComposition,
    };
  }
  const execution = detailExecution ?? listExecution;
  const blocker = execution?.blocker ?? "verified_seller_order_read_required";
  const merchantSystemUnavailable = blocker.startsWith("merchant_system:");
  const selectionRequired = blocker === "seller_order_reference_missing" || blocker === "seller_order_reference_ambiguous";
  const body = merchantSystemUnavailable
    ? "I could not load current order or sales facts from the connected merchant system. I did not create or change an order, payment, reminder, or customer record. Try again when the provider is available."
    : selectionRequired
    ? "Choose an order from the current seller work list, or send “orders” to refresh it."
    : "I couldn’t open that order for this account.";
  const responseComposition = input.groundedResponseEnabled
    ? composeGroundedSellerOrderResponse({
        purpose: selectionRequired ? "seller_order_selection_required" : "seller_order_access_denied",
        blocker,
        body,
      })
    : undefined;
  return {
    sellerOrders: { step: "completed" },
    state: selectionRequired ? "seller_orders_selection_required" : "seller_orders_access_denied",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
    merchant: context?.merchant,
    responseComposition,
  };
}

async function sellerOrderListReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; now: string },
  merchant: MerchantRecord,
): Promise<{ sellerOrders: SellerOrdersMetadata; state: string; outboundMessage: MessageEventRecord; merchant: MerchantRecord }> {
  const orders: OrderRecord[] = [];
  for (const order of await ordersForMerchant(db, merchant.id)) {
    const quote = await latestPendingShipmentQuote(db, order.id);
    const booking = quote ? await shipmentBookingStateForQuote(db, quote.id) : undefined;
    if (booking && ["pending", "processing", "retry", "reconciling"].includes(booking.status)) continue;
    if (nextSellerOrderAction(order, quote)) orders.push(order);
    if (orders.length === 5) break;
  }

  if (orders.length === 0) {
    return {
      sellerOrders: { step: "completed" },
      state: "seller_orders_empty",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerOrdersEmptyMessage(), input.now),
      merchant,
    };
  }

  return {
    sellerOrders: { step: "list", orderIds: orders.map((order) => order.id) },
    state: "seller_orders_list",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, await sellerOrderListMessage(db, orders), input.now),
    merchant,
  };
}

async function sellerOrderSelectedReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; appUrl?: string; now: string },
  merchant: MerchantRecord,
  order: OrderRecord,
  prefix?: string,
): Promise<{ sellerOrders: SellerOrdersMetadata; state: string; outboundMessage: MessageEventRecord; merchant: MerchantRecord; order: OrderRecord }> {
  return {
    sellerOrders: { step: "selected", selectedOrderId: order.id, selectedOrderNumber: order.orderNumber },
    state: "seller_orders_selected",
    outboundMessage: await insertOrderContextMessage(db, input, order, await sellerOrderDetailMessage(db, merchant, order, prefix)),
    merchant,
    order,
  };
}

async function sellerOrderActionReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; appUrl?: string; now: string },
  merchant: MerchantRecord,
  order: OrderRecord,
  action: SellerOrderActionIntent,
  fact: SellerOrderFulfilmentActionFact,
): Promise<{ sellerOrders: SellerOrdersMetadata; state: string; outboundMessage: MessageEventRecord; merchant: MerchantRecord; order: OrderRecord }> {
  const nextAction = nextSellerOrderAction(order, await latestPendingShipmentQuote(db, order.id));
  const body = await sellerOrderActionBody(db, order, action, fact);
  const checkingDelivery = action === "confirm_dispatch" && fact.providerOutcome === "queued";

  return {
    sellerOrders: {
      step: nextAction || checkingDelivery ? "selected" : "completed",
      selectedOrderId: nextAction || checkingDelivery ? order.id : undefined,
      selectedOrderNumber: nextAction || checkingDelivery ? order.orderNumber : undefined,
      lastAction: action,
    },
    state: nextAction || checkingDelivery ? "seller_orders_selected" : "seller_orders_completed",
    outboundMessage: await insertOrderContextMessage(
      db,
      input,
      order,
      fact.providerOutcome === "queued"
        ? textInputPrompt(body)
        : nextAction ? await sellerOrderDetailMessage(db, merchant, order, body) : sellerOrderCompletedMessage(body),
    ),
    merchant,
    order,
  };
}

async function advanceSellerCustomers(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    metadata: ChatMetadata;
    user: UserRecord;
    body: string | undefined;
    provider: WhatsAppProvider;
    sourceEventId: string;
    traceId: string;
    plannedRead?: ConversationReadPlanResult;
    sellerCustomerResume?: boolean;
    groundedResponseEnabled?: boolean;
    now: string;
  },
): Promise<{
  sellerCustomers: SellerCustomersMetadata;
  state: string;
  outboundMessage: MessageEventRecord;
  merchant?: MerchantRecord;
  responseComposition?: GroundedBuyerDiscoveryResponse;
  toolExecution?: ConversationToolExecution;
}> {
  if (input.plannedRead) {
    return await sellerCustomerReadReply(db, input, input.plannedRead);
  }
  const merchant = await existingSellerMerchant(db, input.user);
  const answer = optional(input.body);

  const existing = input.metadata.sellerCustomers;

  if (!existing || answer === "list") {
    return sellerCustomerListReply(db, input, merchant);
  }

  if (existing.step === "list" && answer) {
    const customer = await sellerCustomerFromSelection(db, merchant.id, existing, answer);

    if (customer) {
      return sellerCustomerSelectedReply(db, input, merchant, customer);
    }

    return {
      sellerCustomers: existing,
      state: "seller_customers_list",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerCustomersRecoveryMessage(), input.now),
      merchant,
    };
  }

  if (existing.step === "selected" && existing.selectedBuyerId && !answer) {
    const customer = await sellerCustomerForMerchant(db, merchant.id, existing.selectedBuyerId);
    return customer
      ? sellerCustomerSelectedReply(db, input, merchant, customer, "Resumed after checking this customer is still in your shop history.")
      : sellerCustomerListReply(db, input, merchant);
  }

  if (existing.step === "selected" && existing.selectedBuyerId && answer) {
    const customer = await sellerCustomerForMerchant(db, merchant.id, existing.selectedBuyerId);
    const template = customer ? sellerFollowUpTemplateFromReply(answer, customer) : undefined;

    if (!customer) {
      return sellerCustomerListReply(db, input, merchant);
    }

    if (!template) {
      return sellerCustomerSelectedReply(db, input, merchant, customer, "Use one of the follow-up buttons.");
    }

    const permission = await sellerFollowUpPermission(db, customer, template);
    if (!permission.allowed) {
      return sellerCustomerSelectedReply(db, input, merchant, customer, permission.reason);
    }

    const body = sellerFollowUpBody(merchant, customer, template);
    const confirmation: NonNullable<SellerCustomersMetadata["confirmation"]> = {
      token: randomUUID(),
      buyerId: customer.buyer.id,
      template,
      messageDigest: createHash("sha256").update(body).digest("hex"),
    };
    return {
      sellerCustomers: { step: "preview", selectedBuyerId: customer.buyer.id, lastTemplate: template, confirmation },
      state: "seller_customer_follow_up_confirmation",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        sellerFollowUpPreviewMessage(customer, body, permission.reason, confirmation.token),
        input.now,
      ),
      merchant,
    };
  }

  if (existing.step === "preview" && existing.selectedBuyerId && existing.confirmation) {
    const customer = await sellerCustomerForMerchant(db, merchant.id, existing.selectedBuyerId);
    if (!customer || customer.buyer.id !== existing.confirmation.buyerId) {
      return sellerCustomerListReply(db, input, merchant);
    }
    if (isBoundSellerFollowUpCancellation(answer, existing.confirmation)) {
      return sellerCustomerSelectedReply(db, input, merchant, customer, "Cancelled. No follow-up message was sent.");
    }
    if (isBoundSellerFollowUpEdit(answer, existing.confirmation)) {
      return sellerCustomerSelectedReply(db, input, merchant, customer, "Choose the follow-up you want to review instead. Nothing has been sent.");
    }
    const permission = await sellerFollowUpPermission(db, customer, existing.confirmation.template);
    const body = sellerFollowUpBody(merchant, customer, existing.confirmation.template);
    const messageDigest = createHash("sha256").update(body).digest("hex");
    if (!permission.allowed) {
      return sellerCustomerSelectedReply(db, input, merchant, customer, permission.reason);
    }
    if (!isBoundSellerFollowUpConfirmation(answer, existing.confirmation) || messageDigest !== existing.confirmation.messageDigest) {
      if (messageDigest !== existing.confirmation.messageDigest) {
        return sellerCustomerSelectedReply(db, input, merchant, customer, "The message changed. Review it again before sending.");
      }
      return {
        sellerCustomers: existing,
        state: "seller_customer_follow_up_confirmation",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerFollowUpPreviewMessage(customer, body, permission.reason, existing.confirmation.token), input.now),
        merchant,
      };
    }

    const action = await queueSellerCustomerFollowUpAction(db, {
      actorUserId: input.user.id,
      merchantId: merchant.id,
      buyerId: customer.buyer.id,
      template: existing.confirmation.template,
      provider: input.provider.name,
      idempotencyKey: `seller-follow-up:${merchant.id}:${customer.buyer.id}:${existing.confirmation.template}`,
      traceId: input.traceId,
      now: new Date(input.now),
    });
    const responseBody = `Queued the ${sellerFollowUpTemplateLabel(existing.confirmation.template)} for ${customer.buyer.name ?? "this customer"}. Delivery is not confirmed yet.`;
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerActionResponse({ purpose: "seller_customer_follow_up_queued", tool: "queue_seller_customer_follow_up", fact: action.fact, body: responseBody })
      : undefined;

    return {
      sellerCustomers: { step: "sent", selectedBuyerId: customer.buyer.id, lastTemplate: existing.confirmation.template },
      state: "seller_customers_queued",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        sellerFollowUpSentMessage(responseComposition?.body ?? responseBody),
        input.now,
      ),
      merchant,
      responseComposition,
      toolExecution: { tool: "queue_seller_customer_follow_up", status: "executed", result: action.fact, evidence: { receiptId: action.receiptId } },
    };
  }

  return sellerCustomerListReply(db, input, merchant);
}

async function advanceBuyerDiscovery(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    metadata: ChatMetadata;
    user: UserRecord;
    body: string | undefined;
    provider: WhatsAppProvider;
    paymentProvider?: PaymentProvider;
    paymentDeliveryMode?: DeliveryMode;
    logisticsProvider?: LogisticsProvider;
    automatedCommerceWritesEnabled: boolean;
    stagingCommerceEnv?: RuntimeEnv;
    appUrl?: string;
    event: WhatsAppInboundWebhookEvent;
    metaCatalogId?: string;
    addressFlowId?: string;
    paymentFlowId?: string;
    buyerCheckoutFlowId?: string;
    buyerCheckoutFlowEnabled?: boolean;
    retentionSavedIntentsEnabled?: boolean;
    retentionAlertsEnabled?: boolean;
    savedRequestOffer?: boolean;
    flowTokenSecret?: string;
    uploadStorage?: UploadStorage;
    conversationAction?: ConversationAction;
    selectionIndex?: number;
    commerceState: CommerceSessionState;
    plannedRecommendations?: BuyerRecommendation[];
    plannedExternalRecommendations?: ExternalBuyerRecommendation[];
    supplyDemandLedgerId?: string;
    plannedGroupDeals?: GroupDealPage[];
    deliveryQuoteBlocked: boolean;
    structuredSearchRequested: boolean;
    pickTurn?: PickTurn;
    dialoguePolicyNotice?: string;
    groundedResponseEnabled: boolean;
    acceptedSemanticDelta?: SemanticTurnDelta;
    readToolExecutions: ConversationToolExecution[];
    buyerSavedCartContext?: { cart: CartRecord; fact: BuyerSavedCartToolFact };
    buyerPendingCheckoutContext?: { action: PendingActionRecord<PendingPlaceOrderPayload>; fact: BuyerPendingCheckoutToolFact };
    buyerPendingCheckoutChecked: boolean;
    buyerSavedCartRecoverySource?: "bounded_reference" | "cart_follow_up";
    now: string;
  },
): Promise<{
  buyerDiscovery: BuyerDiscoveryMetadata;
  state: string;
  outboundMessage: MessageEventRecord;
  recommendations?: BuyerRecommendation[];
  selectedRecommendation?: BuyerRecommendation;
  order?: OrderRecord;
  payment?: PaymentRecord;
  cart?: CartRecord;
  toolExecutions?: ConversationToolExecution[];
  responseComposition?: GroundedBuyerDiscoveryResponse;
}> {
  const answer = optional(input.body);
  const structuredSearchQuery = commerceSearchQuery(answer, input.commerceState, input.metadata);
  const existing = input.metadata.buyerDiscovery;

  if (input.session.state === "buyer_order_payment_pending" && input.event.media && (input.event.messageType === "image" || input.event.messageType === "document")) {
    if (!existing?.orderId || !existing.paymentId) throw new Error("Payment proof is not bound to an active WhatsApp order.");
    if (!input.uploadStorage || !input.provider.downloadMedia) {
      return {
        buyerDiscovery: existing,
        state: "buyer_payment_receipt_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt("I could not securely retrieve that payment document. Nothing was accepted or marked paid. Please retry after WhatsApp private media storage is available."), input.now),
        recommendations: existing.recommendations,
      };
    }
    const file = await input.provider.downloadMedia(input.event.media);
    const upload = await createPrivateUpload(db, input.uploadStorage, {
      file: { contentType: file.contentType, data: file.data, fileName: file.fileName },
      orderId: existing.orderId,
      ownerUserId: input.user.id,
      purpose: "payment_receipt",
    });
    try {
      const receipt = await submitPaymentReceipt(db, { buyerId: input.user.id, paymentId: existing.paymentId, receiptUrl: privateUploadPath(upload) });
      return {
        buyerDiscovery: existing,
        state: "buyer_payment_receipt_pending_review",
        outboundMessage: await insertOutboundWhatsAppMessage(
          db,
          input.session,
          input.provider,
          interactiveButtons("Your payment evidence was received securely. We’ll update you after it has been checked.", [
            { id: `Track order ${existing.orderNumber ?? ""}`.trim(), title: "View payment status" },
          ]),
          input.now,
        ),
        recommendations: existing.recommendations,
      };
    } catch (error) {
      await removePrivateUpload(db, input.uploadStorage, upload.id).catch(() => undefined);
      throw error;
    }
  }

  if (input.session.state === "buyer_order_address_pending" && input.event.location && existing?.step === "address" && input.addressFlowId) {
    const subject = existing.pendingGroupDealCode
      ? { type: "group_deal" as const, id: existing.pendingGroupDealCode, legacyToken: `group-deal-address:${input.session.id}:${existing.pendingGroupDealCode}` }
      : existing.pendingCatalogOrder?.cartId && existing.selectedVariantId
        ? { type: "cart" as const, id: existing.pendingCatalogOrder.cartId, legacyToken: `address:${input.session.id}:${existing.selectedVariantId}` }
        : undefined;
    if (!subject) throw new Error("Shared delivery location has no active checkout address subject.");
    const next = { ...existing, pendingLocation: input.event.location };
    return {
      buyerDiscovery: next,
      state: "buyer_order_address_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, whatsappFlowMessage(
        "Location received. Complete the delivery-details Flow so Neo can bind these coordinates to the textual address and request an exact courier quote.",
        "Add delivery details",
        input.addressFlowId,
        deliveryAddressFlowToken({ secret: input.flowTokenSecret, session: input.session, user: input.user, subjectType: subject.type, subjectId: subject.id, legacyToken: subject.legacyToken, now: input.now }),
        DELIVERY_ADDRESS_FLOW_START_SCREEN,
        "The rider receives both the address and the consented static coordinates.",
      ), input.now),
      recommendations: existing.recommendations,
    };
  }

  const groupDealConfirmation = parsePendingGroupDealParticipationConfirmation(answer);
  if (groupDealConfirmation) {
    try {
      await assertStagingCommerceWrite(db, input.stagingCommerceEnv, input.user.phoneNumber);
      const confirmed = await confirmGroupDealParticipation(db, {
        actionId: groupDealConfirmation.actionId,
        chatSessionId: input.session.id,
        actorUserId: input.user.id,
        payloadDigest: groupDealConfirmation.payloadDigest,
        confirmationEventId: input.event.providerMessageId,
        automatedCommerceWritesEnabled: input.automatedCommerceWritesEnabled,
        now: new Date(input.now),
      });
      return {
        buyerDiscovery: existing
          ? { ...existing, step: confirmed.result.order ? "ordered" : "results", pendingActionId: undefined, pendingGroupDealCode: undefined, orderId: confirmed.result.order?.id, orderNumber: confirmed.result.order?.orderNumber }
          : { step: confirmed.result.order ? "ordered" : "results", recommendations: [], orderId: confirmed.result.order?.id, orderNumber: confirmed.result.order?.orderNumber },
        state: confirmed.result.order ? "buyer_group_deal_order_created" : "buyer_group_deal_joined",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(confirmed.response.body), input.now),
        recommendations: existing?.recommendations,
        order: confirmed.result.order,
        toolExecutions: [confirmed.execution],
        responseComposition: confirmed.response,
      };
    } catch (error) {
      if (error instanceof PendingActionError
        && await completedPendingAction(db, { ...groupDealConfirmation, actionType: "join_group_deal", chatSessionId: input.session.id, actorUserId: input.user.id })) {
        return usedConfirmationReply(db, input, existing);
      }
      if (error instanceof BuyerGroupDealActionError && error.code === "writes_disabled") {
        const body = "Neo's commerce safety switch is on. Your group-deal confirmation is still pending, and no address, participation, stock reservation, order, or audit change was made. You can confirm again when writes resume.";
        const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
          purpose: "group_deal_participation_recovery",
          groundedFacts: [{ source: "session", sourceId: groupDealConfirmation.actionId, kind: "group_deal_confirmation_paused", value: { actionId: groupDealConfirmation.actionId, confirmationPending: true, commerceWritesCreated: false } }],
          recovery: "review_group_deal_confirmation",
          nextStep: "confirm_group_deal_participation",
          surface: "text",
          body,
        });
        return {
          buyerDiscovery: existing ?? { step: "confirm", recommendations: [] },
          state: "buyer_commerce_writes_paused",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
          recommendations: existing?.recommendations,
          responseComposition,
        };
      }
      const body = error instanceof PendingActionError
        ? "That group-deal confirmation is no longer available. Open the current group deal and start again."
        : "The group deal changed before confirmation, so I did not join it or create an order. Open the current deal and try again.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "group_deal_participation_recovery",
        groundedFacts: [{ source: "session", sourceId: groupDealConfirmation.actionId, kind: "group_deal_confirmation_rejected", value: { actionId: groupDealConfirmation.actionId, participantCreated: false, orderCreated: false } }],
        recovery: "restart_group_deal_participation",
        nextStep: "search_again",
        surface: "text",
        body,
      });
      return {
        buyerDiscovery: existing ? { ...existing, step: "results", pendingActionId: undefined, pendingGroupDealCode: undefined } : { step: "results", recommendations: [] },
        state: "buyer_group_deal_revalidation_required",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        recommendations: existing?.recommendations,
        responseComposition,
      };
    }
  }

  const checkoutEditActionId = parsePendingCheckoutEditActionId(answer);
  if (checkoutEditActionId) {
    try {
      const action = await getPendingAction<PendingPlaceOrderPayload>(db, checkoutEditActionId);
      if (action.actionType !== "place_order"
        || action.status !== "awaiting_confirmation"
        || action.chatSessionId !== input.session.id
        || action.actorUserId !== input.user.id) {
        throw new PendingActionError("not_open", "That checkout review is no longer available.");
      }
      const items = pendingOrderItems(action.payload);
      const recommendations: BuyerRecommendation[] = [];
      for (const item of items) {
        const recommendation = await buyerRecommendationForVariant(db, item.productVariantId);
        if (!recommendation) throw new PendingActionError("tampered", `${item.productTitle} is no longer available.`);
        recommendations.push(recommendation);
      }
      const cartId = action.payload.cartId;
      if (!cartId) throw new PendingActionError("tampered", "Checkout cart id is missing.");
      const cartVersion = action.payload.cartVersion;
      if (cartVersion === undefined) throw new PendingActionError("tampered", "Checkout cart version is missing.");
      const pendingCatalogOrder = {
        cartId,
        cartVersion,
        catalogId: input.metaCatalogId ?? "neo",
        retailerId: items[0]!.productVariantId,
        variantId: items[0]!.productVariantId,
        quantity: items[0]!.quantity,
        items: items.map((item) => ({ retailerId: item.productVariantId, variantId: item.productVariantId, quantity: item.quantity })),
      };
      const description = items.length === 1
        ? `${items[0]!.quantity} × ${items[0]!.productTitle}`
        : `${items.reduce((total, item) => total + item.quantity, 0)} units across ${items.length} products`;
      const flow = await sendBuyerCheckoutFlowLaunch(db, input, existing?.query ?? items[0]!.productTitle, recommendations, {
        body: `Edit your saved checkout for ${description}. Delivery, payment method, and review stay together in one Flow.`,
        buttonText: "Checkout",
        checkoutItems: items.map((item) => ({ productVariantId: item.productVariantId, quantity: item.quantity })),
        checkoutDraftActionId: action.id,
        failureFallback: checkoutFlowFailureFallbackMessage(description),
      });
      if (!flow) throw new PendingActionError("not_open", "Checkout is temporarily unavailable.");
      await cancelPendingAction(db, { actionId: action.id, chatSessionId: input.session.id, actorUserId: input.user.id, now: input.now });
      return {
        buyerDiscovery: {
          ...(existing ?? { step: "address" as const }),
          step: "address",
          recommendations,
          selectedProductId: recommendations[0]!.productId,
          selectedVariantId: recommendations[0]!.variantId,
          pendingCatalogOrder,
          pendingActionId: undefined,
          checkoutDraftActionId: action.id,
        },
        state: "buyer_checkout_details_pending",
        outboundMessage: flow,
        recommendations,
        selectedRecommendation: recommendations[0],
      };
    } catch (error) {
      if (!(error instanceof PendingActionError) && !(error instanceof BuyerCheckoutFlowError)) throw error;
      return pendingActionRecoveryReply(db, input, existing, "That checkout review is no longer available. Resume the current cart to review fresh delivery and payment details.", checkoutEditActionId);
    }
  }

  const confirmation = parsePendingActionConfirmation(answer);
  if (confirmation) {
    return advancePendingOrderConfirmation(db, input, existing, confirmation);
  }

  const cancellation = parsePendingActionCancellation(answer);
  if (cancellation) {
    try {
      await cancelPendingAction(db, { actionId: cancellation.actionId, chatSessionId: input.session.id, actorUserId: input.user.id, now: input.now });
      const body = "Checkout cancelled. No address, stock reservation, order, or payment was created.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_cancelled",
        groundedFacts: [{ source: "session", sourceId: cancellation.actionId, kind: "checkout_cancelled", value: { actionId: cancellation.actionId, commerceWritesCreated: false } }],
        recovery: "none",
        nextStep: "none",
        surface: "text",
        body,
      });
      return {
        buyerDiscovery: existing
          ? { ...existing, step: "selected", pendingActionId: undefined, pendingCatalogOrder: undefined, checkoutDraftActionId: undefined }
          : { step: "results", recommendations: [] },
        state: "buyer_order_cancelled",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        recommendations: existing?.recommendations,
        responseComposition,
      };
    } catch (error) {
      if (!(error instanceof PendingActionError)) throw error;
      return pendingActionRecoveryReply(db, input, existing, "That checkout action is no longer available. Please start a fresh checkout.", cancellation.actionId);
    }
  }

  if (input.event.flowResponse?.flow_type === "payment_method" && existing?.step === "payment" && existing.pendingActionId) {
    const action = await getPendingAction<PendingPlaceOrderPayload>(db, existing.pendingActionId);
    if (action.status !== "awaiting_confirmation" || action.actorUserId !== input.user.id || action.chatSessionId !== input.session.id) {
      return pendingActionRecoveryReply(db, input, existing, "That payment-method checkpoint is no longer current. Please resume checkout.");
    }
    await recordFlowSubmission(db, {
      providerMessageId: input.event.providerMessageId,
      flowId: input.paymentFlowId,
      flowToken: input.event.flowResponse.flow_token,
      flowType: "payment_method",
      userId: input.user.id,
      status: "staged_pending_confirmation",
      payload: input.event.flowResponse,
      now: input.now,
    });
    const prefix = "Bank transfer selected. Review the exact checkout below. Neo will send the provider's temporary account here only after you tap Pay Now.";
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "checkout_confirmation",
      groundedFacts: [pendingCheckoutResponseFact(action, "payment_method_selected")],
      recovery: "review_confirmation",
      nextStep: "confirm_or_cancel",
      surface: "buttons",
      body: pendingOrderConfirmationBody(action, prefix),
    });
    return {
      buyerDiscovery: { ...existing, step: "confirm", paymentMethod: "bank_transfer", pendingActionId: action.id },
      state: "buyer_order_confirmation_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, pendingOrderConfirmationMessage(action, prefix, responseComposition?.body), input.now),
      recommendations: existing.recommendations,
      responseComposition,
    };
  }

  if (input.event.flowResponse?.flow_type === "address" && existing?.pendingGroupDealCode) {
    const response = input.event.flowResponse;
    const stagedAddress: StagedDeliveryAddress = {
      recipientName: required(response.recipient_name, "Recipient name"),
      phoneNumber: input.user.phoneNumber,
      line1: required(response.line1, "Street address"),
      line2: optional(response.line2),
      city: required(response.city, "City"),
      state: required(response.state, "State"),
      country: optional(response.country) ?? "Nigeria",
      landmark: optional(response.landmark),
      ...(existing.pendingLocation ? { latitude: existing.pendingLocation.latitude, longitude: existing.pendingLocation.longitude } : {}),
      deliveryInstructions: optional(response.delivery_instructions),
      preferredDeliveryWindow: (optional(response.delivery_window) as StagedDeliveryAddress["preferredDeliveryWindow"]) ?? "earliest_available",
    };
    try {
      const staged = await stageGroupDealParticipation(db, {
        chatSessionId: input.session.id,
        actorUserId: input.user.id,
        buyerId: input.user.id,
        code: existing.pendingGroupDealCode,
        stagedAddress,
        now: new Date(input.now),
      });
      await recordFlowSubmission(db, {
        providerMessageId: input.event.providerMessageId,
        flowId: input.addressFlowId,
        flowToken: response.flow_token,
        flowType: "address",
        userId: input.user.id,
        status: "staged_pending_confirmation",
        payload: { ...response, phone_number: "[WHATSAPP SESSION]" },
        now: input.now,
      });
      return {
        buyerDiscovery: { ...existing, step: "confirm", pendingActionId: staged.action.id },
        state: "buyer_group_deal_confirmation_pending",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, groupDealConfirmationMessage(staged.action, staged.response.body), input.now),
        recommendations: existing.recommendations,
        responseComposition: staged.response,
      };
    } catch {
      await recordFlowSubmission(db, {
        providerMessageId: input.event.providerMessageId,
        flowId: input.addressFlowId,
        flowToken: response.flow_token,
        flowType: "address",
        userId: input.user.id,
        status: "staged_revalidation_failed",
        payload: { ...response, phone_number: "[WHATSAPP SESSION]" },
        now: input.now,
      });
      const body = "That group deal is no longer available on the terms you reviewed. I saved no address, participation, or order.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "group_deal_participation_recovery",
        groundedFacts: [{ source: "runtime", sourceId: existing.pendingGroupDealCode, kind: "group_deal_revalidation_failed", value: { participantCreated: false, orderCreated: false } }],
        recovery: "restart_group_deal_participation",
        nextStep: "search_again",
        surface: "text",
        body,
      });
      return {
        buyerDiscovery: { ...existing, step: "results", pendingActionId: undefined, pendingGroupDealCode: undefined },
        state: "buyer_group_deal_revalidation_required",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        recommendations: existing.recommendations,
        responseComposition,
      };
    }
  }

  const requestedGroupDealCode = groupDealJoinRequest(answer);
  if (requestedGroupDealCode) {
    const page = await groupDealPageByCode(db, requestedGroupDealCode, { now: new Date(input.now) });
    if (!page || page.deal.status !== "active" || page.product.availableForSale <= 0) {
      const body = "That group deal is no longer available to join. Search group deals again for the current options.";
      return {
        buyerDiscovery: existing ?? { step: "results", recommendations: [] },
        state: "buyer_group_deal_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(body), input.now),
        recommendations: existing?.recommendations,
      };
    }
    if (input.buyerCheckoutFlowEnabled || !input.addressFlowId) {
      const body = "Address capture is temporarily unavailable, so I cannot stage this group-deal participation. Nothing was created.";
      return {
        buyerDiscovery: existing ?? { step: "results", recommendations: [] },
        state: "buyer_address_flow_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(body), input.now),
        recommendations: existing?.recommendations,
      };
    }
    const body = `Add the delivery address for ${page.deal.title}. I will show the exact group price and confirmation before anything changes.`;
    return {
      buyerDiscovery: { ...(existing ?? { recommendations: [] }), step: "address", pendingGroupDealCode: page.deal.code, pendingActionId: undefined },
      state: "buyer_group_deal_address_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, whatsappFlowMessage(
        body,
        "Add address",
        input.addressFlowId,
        deliveryAddressFlowToken({
          secret: input.flowTokenSecret,
          session: input.session,
          user: input.user,
          subjectType: "group_deal",
          subjectId: page.deal.code,
          legacyToken: `group-deal-address:${input.session.id}:${page.deal.id}`,
          now: input.now,
        }),
        DELIVERY_ADDRESS_FLOW_START_SCREEN,
        "No participation or order is created until the exact confirmation.",
      ), input.now),
      recommendations: existing?.recommendations,
    };
  }

  const openAction = input.buyerPendingCheckoutChecked
    ? input.buyerPendingCheckoutContext?.action
    : await latestOpenPendingAction<PendingPlaceOrderPayload>(db, input.session.id, "place_order");
  if (input.buyerPendingCheckoutContext?.fact.state === "pending" && !input.buyerPendingCheckoutContext.fact.readyForConfirmation) {
    const { action } = input.buyerPendingCheckoutContext;
    const shopStopped = await reviewedShop(db, action.payload, action.createdAt) === "stopped";
    const body = shopStopped
      ? "That saved checkout was stopped because the shop is not selling on Neo right now. I have not created an order or payment. Please choose a product from another shop."
      : "That saved checkout is no longer current because its cart, item price or stock, or delivery quote changed. Send a current catalogue cart again; I have not created an order or payment.";
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "checkout_recovery",
      groundedFacts: [{ source: "tool", sourceId: "get_buyer_pending_checkout", kind: "pending_checkout_stale", value: input.buyerPendingCheckoutContext.fact }],
      recovery: shopStopped ? "refresh_search" : "correct_cart",
      nextStep: shopStopped ? "search_again" : "send_single_shop_cart",
      surface: "text",
      body,
    });
    return {
      buyerDiscovery: existing ? { ...existing, step: "selected", pendingActionId: undefined } : { step: "results", recommendations: [] },
      state: "buyer_checkout_revalidation_required",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
      recommendations: existing?.recommendations,
      cart: input.buyerSavedCartContext?.cart,
      responseComposition,
    };
  }
  if (openAction && isGenericOrWrongActionConfirmation(answer)) {
    const prefix = "Use the action-specific button below. A free-form reply cannot place an order.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_confirmation",
        groundedFacts: input.buyerPendingCheckoutContext
          ? [{ source: "tool", sourceId: "get_buyer_pending_checkout", kind: "confirmation_still_required", value: input.buyerPendingCheckoutContext.fact }]
          : [pendingCheckoutResponseFact(openAction, "confirmation_still_required")],
      recovery: "review_confirmation",
      nextStep: "confirm_or_cancel",
      surface: "buttons",
      body: pendingOrderConfirmationBody(openAction, prefix),
    });
    return {
      buyerDiscovery: existing ? { ...existing, step: "confirm", pendingActionId: openAction.id } : { step: "confirm", recommendations: [], pendingActionId: openAction.id },
      state: "buyer_order_confirmation_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, pendingOrderConfirmationMessage(openAction, prefix, responseComposition?.body), input.now),
      recommendations: existing?.recommendations,
      responseComposition,
    };
  }

  if (input.buyerSavedCartContext) {
    const { cart, fact: cartFact } = input.buyerSavedCartContext;
    if (openAction?.payload.cartId === cart.id
      && openAction.payload.cartVersion === cart.version
      && openAction.payload.buyerId === input.user.id) {
      const prefix = "Your saved checkout is still waiting for the action-specific confirmation below.";
      const body = pendingOrderConfirmationBody(openAction, prefix);
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_confirmation",
        groundedFacts: input.buyerPendingCheckoutContext
          ? [{ source: "tool", sourceId: "get_buyer_pending_checkout", kind: "bounded_cart_resume", value: input.buyerPendingCheckoutContext.fact }]
          : [pendingCheckoutResponseFact(openAction, "bounded_cart_resume")],
        recovery: "review_confirmation",
        nextStep: "confirm_or_cancel",
        surface: "buttons",
        body,
      });
      return {
        buyerDiscovery: existing ? { ...existing, step: "confirm", pendingActionId: openAction.id } : { step: "confirm", recommendations: [], pendingActionId: openAction.id },
        state: "buyer_order_confirmation_pending",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, pendingOrderConfirmationMessage(openAction, prefix, responseComposition?.body), input.now),
        recommendations: existing?.recommendations,
        cart,
        responseComposition,
      };
    }

    const recommendations: BuyerRecommendation[] = [];
    for (const item of cart.items) {
      const recommendation = await buyerRecommendationForVariant(db, item.productVariantId);
      if (recommendation) recommendations.push(recommendation);
    }
    const mappings = cartFact.readyForAddress && input.metaCatalogId && recommendations.length === cart.items.length
      ? await syncedMetaCatalogItems(db, cart.items.map((item) => item.productVariantId), input.metaCatalogId)
      : [];
    const itemCount = cart.items.reduce((sum, item) => sum + item.quantity, 0);
    if (!cartFact.readyForAddress || !input.addressFlowId || !input.metaCatalogId || recommendations.length !== cart.items.length || mappings.length !== cart.items.length) {
      const body = !cartFact.readyForAddress || recommendations.length !== cart.items.length
        ? "At least one item in that saved cart changed price, is no longer published, or lacks the requested stock. Send a current catalogue cart again; I have not created an order or payment."
        : `I found your saved cart with ${itemCount} ${itemCount === 1 ? "unit" : "units"} across ${cart.items.length} ${cart.items.length === 1 ? "product" : "products"}. Send the current catalogue cart again so I can bind its live items and collect the address safely.`;
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [{ source: "tool", sourceId: "get_buyer_saved_cart", kind: "bounded_buyer_cart", value: cartFact }],
        recovery: "correct_cart",
        nextStep: "send_single_shop_cart",
        surface: "text",
        body,
      });
      return {
        buyerDiscovery: { step: "selected", recommendations },
        state: "buyer_cart_resume_requires_resubmission",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        recommendations,
        cart,
        responseComposition,
      };
    }

    const mappingByVariant = new Map(mappings.map((mapping) => [mapping.productVariantId, mapping]));
    const pendingItems = cart.items.map((item) => ({
      retailerId: mappingByVariant.get(item.productVariantId)!.productRetailerId,
      variantId: item.productVariantId,
      quantity: item.quantity,
    }));
    const selected = recommendations[0]!;
    const pendingCatalogOrder = {
      cartId: cart.id,
      cartVersion: cart.version,
      catalogId: input.metaCatalogId,
      retailerId: pendingItems[0]!.retailerId,
      variantId: pendingItems[0]!.variantId,
      quantity: pendingItems[0]!.quantity,
      items: pendingItems,
    };
    const body = input.buyerSavedCartRecoverySource === "cart_follow_up"
      ? `I received your cart: ${itemCount} ${itemCount === 1 ? "unit" : "units"} across ${cart.items.length} ${cart.items.length === 1 ? "product" : "products"}. Add the delivery address to continue.`
      : `I found your saved cart with ${itemCount} ${itemCount === 1 ? "unit" : "units"} across ${cart.items.length} ${cart.items.length === 1 ? "product" : "products"}. Add the delivery address to continue.`;
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "checkout_address_required",
      groundedFacts: [{ source: "tool", sourceId: "get_buyer_saved_cart", kind: "bounded_buyer_cart", value: cartFact }],
      recovery: "resume_checkout",
      nextStep: "add_delivery_address",
      surface: "flow",
      body,
    });
    return {
      buyerDiscovery: {
        step: "address",
        recommendations,
        selectedProductId: selected.productId,
        selectedVariantId: selected.variantId,
        pendingCatalogOrder,
      },
      state: "buyer_order_address_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, whatsappFlowMessage(
        responseComposition?.body ?? body,
        "Add address",
        input.addressFlowId,
        deliveryAddressFlowToken({
          secret: input.flowTokenSecret,
          session: input.session,
          user: input.user,
          subjectType: "cart",
          subjectId: cart.id,
          legacyToken: `address:${input.session.id}:${selected.variantId}`,
          now: input.now,
        }),
        DELIVERY_ADDRESS_FLOW_START_SCREEN,
        "Delivery is assumed unless you ask for pickup.",
      ), input.now),
      recommendations,
      selectedRecommendation: selected,
      cart,
      responseComposition,
    };
  }

  const mixedCartShopId = answer?.match(/^continue_shop:(.+)$/)?.[1];
  if (mixedCartShopId && existing?.mixedCartRecovery) {
    const group = existing.mixedCartRecovery.groups.find((candidate) => candidate.storeId === mixedCartShopId);
    if (!group) {
      return {
        buyerDiscovery: existing,
        state: "buyer_catalog_cart_split_required",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt("That shop is no longer part of this cart recovery. Reopen the products and choose again."), input.now),
        recommendations: existing.recommendations,
      };
    }
    const selectedItems: Array<{ selected: BuyerRecommendation; quantity: number }> = [];
    for (const item of group.items) {
      const selected = await buyerRecommendationForVariant(db, item.variantId);
      if (!selected || selected.storeId !== group.storeId || selected.merchantId !== group.merchantId) {
        return {
          buyerDiscovery: existing,
          state: "buyer_catalog_item_expired",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt("At least one product from that shop is no longer available. Nothing was saved; search again for current options."), input.now),
          recommendations: existing.recommendations,
        };
      }
      selectedItems.push({ selected, quantity: item.quantity });
    }
    const mutated = await executeRegisteredConversationAction({
      tool: "update_buyer_cart",
      authorization: { kind: "verified_buyer", actorUserId: input.user.id, idempotencyKey: input.event.providerMessageId },
      execute: async () => await replaceActiveBuyerCart(db, {
        buyerId: input.user.id,
        merchantId: group.merchantId,
        sourceChannel: "whatsapp",
        items: selectedItems.map((item) => ({ productVariantId: item.selected.variantId, quantity: item.quantity })),
      }),
      summarize: (cart) => ({
        authorization: { kind: "verified_buyer", chatSessionId: input.session.id, actorUserId: input.user.id, subjectBuyerId: input.user.id, idempotencyKey: input.event.providerMessageId },
        cartId: cart.id,
        cartVersion: cart.version,
        merchantId: cart.merchantId,
        status: cart.status,
        itemCount: cart.items.reduce((sum, item) => sum + item.quantity, 0),
        productCount: cart.items.length,
        subtotal: cart.subtotal,
        currency: cart.currency,
        items: cart.items.map((item) => ({ productId: item.productId, variantId: item.productVariantId, quantity: item.quantity, unitPrice: item.unitPrice })),
      }),
    });
    const cart = mutated.value;
    if (input.buyerCheckoutFlowEnabled || !input.addressFlowId) {
      return {
        buyerDiscovery: { ...existing, mixedCartRecovery: undefined },
        state: "buyer_address_flow_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt("Your one-shop cart is saved, but delivery address capture is temporarily unavailable. Try again shortly."), input.now),
        recommendations: selectedItems.map((item) => item.selected),
        cart,
        toolExecutions: [mutated.execution],
      };
    }
    const selected = selectedItems[0]!.selected;
    const pendingCatalogOrder = {
      cartId: cart.id,
      cartVersion: cart.version,
      catalogId: input.metaCatalogId ?? "seller-first-recovery",
      retailerId: selected.variantId,
      variantId: selected.variantId,
      quantity: selectedItems[0]!.quantity,
      items: selectedItems.map((item) => ({ retailerId: item.selected.variantId, variantId: item.selected.variantId, quantity: item.quantity })),
    };
    const recommendations = selectedItems.map((item) => item.selected);
    const itemCount = selectedItems.reduce((total, item) => total + item.quantity, 0);
    const body = `Continuing with ${selected.storeName}: ${itemCount} ${itemCount === 1 ? "item" : "items"}. Add the delivery address to continue.`;
    return {
      buyerDiscovery: { ...existing, step: "address", recommendations, selectedProductId: selected.productId, selectedVariantId: selected.variantId, pendingCatalogOrder, mixedCartRecovery: undefined },
      state: "buyer_order_address_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, whatsappFlowMessage(
        body,
        "Add address",
        input.addressFlowId,
        deliveryAddressFlowToken({
          secret: input.flowTokenSecret,
          session: input.session,
          user: input.user,
          subjectType: "cart",
          subjectId: cart.id,
          legacyToken: `address:${input.session.id}:${selected.variantId}`,
          now: input.now,
        }),
        DELIVERY_ADDRESS_FLOW_START_SCREEN,
        "One checkout contains products from one shop only.",
      ), input.now),
      recommendations,
      selectedRecommendation: selected,
      cart,
      toolExecutions: [mutated.execution],
    };
  }

  if (input.event.referredProduct) {
    const referred = input.event.referredProduct;
    const variantId = (!input.metaCatalogId || referred.catalogId === input.metaCatalogId)
      ? await productVariantIdForRetailerId(db, referred.catalogId, referred.retailerId)
      : undefined;
    const selected = variantId ? await buyerRecommendationForVariant(db, variantId) : undefined;

    if (!selected) {
      if (input.groundedResponseEnabled) {
        const responseComposition = composeGroundedBuyerDiscoveryResponse({
          purpose: "stale_reference",
          referenceType: "catalogue_product",
        });
        return {
          buyerDiscovery: existing ?? { step: "results", recommendations: [] },
          state: "buyer_catalog_item_expired",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition.body), input.now),
          responseComposition,
        };
      }
      return {
        buyerDiscovery: existing ?? { step: "results", recommendations: [] },
        state: "buyer_catalog_item_expired",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt("That product is no longer available from this chat. Please choose another listed option."), input.now),
      };
    }

    const buyerDiscovery: BuyerDiscoveryMetadata = {
      step: "selected",
      query: existing?.query,
      recommendations: [selected],
      selectedProductId: selected.productId,
      selectedVariantId: selected.variantId,
    };
    const selectedBody = selectedProductContextBody(selected);
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedWorkflowResponse({
          purpose: "product_selected",
          groundedFacts: [selectedProductResponseFact(selected, "referred_catalogue_product")],
          recovery: "none",
          nextStep: "add_to_cart",
          surface: publicMediaUrl(selected.imageUrl, input.appUrl) ? "image" : "text",
          body: selectedBody,
        })
      : undefined;

    return {
      buyerDiscovery,
      state: "buyer_product_selected",
      outboundMessage: await sendSelectedProductContextMessage(db, input, selected, responseComposition?.body),
      recommendations: buyerDiscovery.recommendations,
      selectedRecommendation: selected,
      responseComposition,
    };
  }

  if (isBuyerCheckoutFlowKey(input.event.flowResponse?.flow_type)) {
    const completion = validateBuyerCheckoutFlowResponse(input.event.flowResponse!).response;
    const selectedItems: Array<{ selected: BuyerRecommendation; quantity: number }> = [];
    for (const item of completion.items) {
      const selected = await buyerRecommendationForVariant(db, item.productVariantId);
      if (!selected) {
        const body = "At least one reviewed product is no longer published and in stock. Nothing was saved; reopen the shopping Flow to review the current options.";
        return {
          buyerDiscovery: existing ?? { step: "results", recommendations: [] },
          state: "buyer_checkout_flow_stale",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(body), input.now),
        };
      }
      selectedItems.push({ selected, quantity: item.quantity });
    }
    if (new Set(selectedItems.map((item) => item.selected.storeId)).size !== 1
      || selectedItems[0]?.selected.storeId !== completion.store_id
      || new Set(selectedItems.map((item) => item.selected.merchantId)).size !== 1) {
      throw new Error("Every buyer checkout Flow item must still belong to the reviewed shop.");
    }
    const selected = selectedItems[0]!.selected;
    const merchant = await getMerchant(db, selected.merchantId);
    if (!merchant.pickupAddressId || merchant.pickupAddressId !== completion.quote_pickup_address_id) {
      throw new Error("The seller pickup address changed after the buyer checkout Flow review.");
    }
    const mutated = await executeRegisteredConversationAction({
      tool: "update_buyer_cart",
      authorization: { kind: "verified_buyer", actorUserId: input.user.id, idempotencyKey: `${input.event.providerMessageId}:cart` },
      execute: async () => await replaceActiveBuyerCart(db, {
        buyerId: input.user.id,
        merchantId: selected.merchantId,
        sourceChannel: "whatsapp",
        items: selectedItems.map((item) => ({ productVariantId: item.selected.variantId, quantity: item.quantity })),
      }),
      summarize: (cart) => ({
        authorization: { kind: "verified_buyer", chatSessionId: input.session.id, actorUserId: input.user.id, subjectBuyerId: input.user.id, idempotencyKey: `${input.event.providerMessageId}:cart` },
        cartId: cart.id,
        cartVersion: cart.version,
        merchantId: cart.merchantId,
        status: cart.status,
        itemCount: cart.items.reduce((sum, item) => sum + item.quantity, 0),
        productCount: cart.items.length,
        subtotal: cart.subtotal,
        currency: cart.currency,
        items: cart.items.map((item) => ({ productId: item.productId, variantId: item.productVariantId, quantity: item.quantity, unitPrice: item.unitPrice })),
      }),
    });
    const cart = mutated.value;
    const stagedAddress: StagedDeliveryAddress = {
      recipientName: completion.recipient_name,
      phoneNumber: input.user.phoneNumber,
      line1: completion.line1,
      ...(completion.line2 ? { line2: completion.line2 } : {}),
      city: completion.city,
      state: completion.state,
      country: completion.country,
      ...(completion.landmark ? { landmark: completion.landmark } : {}),
      ...(completion.delivery_instructions ? { deliveryInstructions: completion.delivery_instructions } : {}),
      preferredDeliveryWindow: completion.delivery_window,
    };
    const accepted = await executeRegisteredConversationAction({
      tool: "accept_checkout_quote",
      authorization: { kind: "verified_buyer", actorUserId: input.user.id, idempotencyKey: `${input.event.providerMessageId}:quote` },
      execute: async () => await stagePendingPlaceOrderAction(db, {
        session: input.session,
        user: input.user,
        selected,
        quantity: selectedItems[0]!.quantity,
        items: selectedItems,
        cartId: cart.id,
        cartVersion: cart.version,
        stagedAddress,
        pickupAddressId: completion.quote_pickup_address_id,
        actionReference: input.event.providerMessageId,
        now: input.now,
        deliveryQuote: {
          provider: completion.quote_provider,
          providerReference: completion.quote_provider_reference,
          service: completion.quote_service,
          fee: completion.quote_fee,
          currency: completion.quote_currency,
          promisedDeliveryWindow: completion.quote_delivery_window,
          pickupAddressId: completion.quote_pickup_address_id,
          expiresAt: completion.quote_expires_at,
        },
      }),
      summarize: (action) => ({
        authorization: { kind: "verified_buyer", chatSessionId: input.session.id, actorUserId: input.user.id, subjectBuyerId: input.user.id, idempotencyKey: `${input.event.providerMessageId}:quote` },
        actionId: action.id,
        payloadDigest: action.payloadDigest,
        cartId: cart.id,
        cartVersion: cart.version,
        addressPresent: true as const,
        deliveryArea: { city: action.payload.stagedAddress.city, state: action.payload.stagedAddress.state, country: action.payload.stagedAddress.country },
        quote: {
          provider: action.payload.deliveryQuote.provider,
          service: action.payload.deliveryQuote.service,
          fee: action.payload.deliveryQuote.fee,
          currency: action.payload.deliveryQuote.currency,
          promisedDeliveryWindow: action.payload.deliveryQuote.promisedDeliveryWindow,
          expiresAt: action.payload.deliveryQuote.expiresAt,
        },
        total: action.payload.total,
        currency: action.payload.currency,
        readyForConfirmation: true as const,
      }),
    });
    const action = accepted.value;
    const flowSessionId = required(input.event.buyerCheckoutFlowSessionId, "Buyer checkout Flow session id");
    const resultDigest = required(input.event.buyerCheckoutFlowResultDigest, "Buyer checkout Flow result digest");
    await recordFlowSubmission(db, {
      providerMessageId: input.event.providerMessageId,
      flowId: input.buyerCheckoutFlowId,
      flowToken: completion.flow_token,
      flowType: "buyer_checkout",
      flowSessionId,
      contractVersion: "buyer_checkout@1",
      screen: "REVIEW",
      subjectType: "flow_session",
      subjectId: flowSessionId,
      resultDigest,
      expiresAt: completion.quote_expires_at,
      userId: input.user.id,
      merchantId: selected.merchantId,
      status: "staged_pending_confirmation",
      payload: { flow_type: BUYER_CHECKOUT_FLOW_KEY, flow_session_id: flowSessionId, store_id: completion.store_id, item_count: String(completion.items.length), address: "[REDACTED BUYER ADDRESS]" },
      now: input.now,
    });
    await completeBuyerCheckoutFlowSession(db, flowSessionId, resultDigest, input.now);
    const recommendations = selectedItems.map((item) => item.selected);
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "checkout_confirmation",
      groundedFacts: [
        { source: "tool", sourceId: "update_buyer_cart", kind: "buyer_cart", value: mutated.execution.result },
        { source: "tool", sourceId: "accept_checkout_quote", kind: "checkout_staged", value: accepted.execution.result },
      ],
      recovery: "review_confirmation",
      nextStep: "confirm_or_cancel",
      surface: "buttons",
      body: pendingOrderConfirmationBody(action),
    });
    await sendSelectedProductImage(db, input, selected, undefined, `${selected.title} · ${formatNaira(selected.price)}`, recommendations.length);
    return {
      buyerDiscovery: {
        step: "confirm",
        query: existing?.query,
        recommendations,
        selectedProductId: selected.productId,
        selectedVariantId: selected.variantId,
        pendingActionId: action.id,
        paymentMethod: "bank_transfer",
      },
      state: "buyer_order_confirmation_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, pendingOrderConfirmationMessage(action, undefined, responseComposition?.body), input.now),
      recommendations,
      selectedRecommendation: selected,
      cart,
      toolExecutions: [mutated.execution, accepted.execution],
      responseComposition,
    };
  }

  if (input.event.catalogOrder) {
    const catalogOrder = input.event.catalogOrder;
    if (!input.metaCatalogId || catalogOrder.catalogId !== input.metaCatalogId) {
      const body = "That cart is not linked to Neo's active catalogue. Please search again.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [{ source: "runtime", sourceId: "active_meta_catalogue", kind: "catalogue_mismatch", value: { activeCatalogueAvailable: Boolean(input.metaCatalogId) } }],
        recovery: "refresh_search",
        nextStep: "search_again",
        surface: "text",
        body,
      });
      return {
        buyerDiscovery: existing ?? { step: "results", recommendations: [] },
        state: "buyer_catalog_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        responseComposition,
      };
    }
    if (catalogOrder.items.length === 0) {
      const body = "That catalogue cart is empty. Add an available product and send it again.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [{ source: "session", sourceId: "catalogue_cart", kind: "cart_empty", value: { itemCount: 0 } }],
        recovery: "correct_cart",
        nextStep: "add_to_cart",
        surface: "text",
        body,
      });
      return {
        buyerDiscovery: existing ?? { step: "results", recommendations: [] },
        state: "buyer_catalog_item_expired",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        responseComposition,
      };
    }
    const resolved: Array<{ retailerId: string; quantity: number; selected: BuyerRecommendation }> = [];
    for (const item of catalogOrder.items) {
      const variantId = await productVariantIdForRetailerId(db, catalogOrder.catalogId, item.retailerId);
      const selected = existing?.recommendations?.find((recommendation) => recommendation.variantId === variantId);
      if (!variantId || !selected) {
        const body = "At least one cart item is no longer available from this chat. Please search again.";
        const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
          purpose: "checkout_recovery",
          groundedFacts: [{ source: "session", sourceId: item.retailerId, kind: "cart_item_unavailable", value: { retailerId: item.retailerId, quantity: item.quantity } }],
          recovery: "refresh_search",
          nextStep: "search_again",
          surface: "text",
          body,
        });
        return {
          buyerDiscovery: existing ?? { step: "results", recommendations: [] },
          state: "buyer_catalog_item_expired",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
          responseComposition,
        };
      }
      resolved.push({ retailerId: item.retailerId, quantity: item.quantity, selected });
    }
    const merchantIds = new Set(resolved.map((item) => item.selected.merchantId));
    if (merchantIds.size !== 1) {
      const recommendations = resolved.map((item) => item.selected);
      const body = "That cart contains products from different sellers. Nothing was saved. Choose which seller to continue with.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [{ source: "session", sourceId: "catalogue_cart", kind: "cross_seller_cart", value: { merchantCount: merchantIds.size, commerceWritesCreated: false } }],
        recovery: "correct_cart",
        nextStep: input.buyerCheckoutFlowEnabled ? "open_buyer_checkout_flow" : "send_single_shop_cart",
        surface: input.buyerCheckoutFlowEnabled ? "flow" : "text",
        body,
      });
      const flow = await sendBuyerCheckoutFlowLaunch(
        db,
        input,
        existing?.query ?? "Mixed cart recovery",
        recommendations,
        {
          body: responseComposition?.body ?? body,
          recoveryItems: resolved.map((item) => ({ productVariantId: item.selected.variantId, quantity: item.quantity })),
          failureFallback: sellerFirstCartRecoveryMessage(resolved),
        },
      );
      return {
        buyerDiscovery: {
          ...(existing ?? { step: "results" as const }),
          recommendations,
          mixedCartRecovery: mixedCartRecoveryGroups(resolved),
        },
        state: "buyer_catalog_cart_split_required",
        outboundMessage: flow ?? await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerFirstCartRecoveryMessage(resolved), input.now),
        recommendations,
        responseComposition,
      };
    }
    const storeIds = new Set(resolved.map((item) => item.selected.storeId));
    if (storeIds.size !== 1) {
      const recommendations = resolved.map((item) => item.selected);
      const body = "That cart contains products from different shops. Nothing was saved. Choose which shop to continue with.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [{ source: "session", sourceId: "catalogue_cart", kind: "cross_shop_cart", value: { storeCount: storeIds.size, commerceWritesCreated: false } }],
        recovery: "correct_cart",
        nextStep: input.buyerCheckoutFlowEnabled ? "open_buyer_checkout_flow" : "send_single_shop_cart",
        surface: input.buyerCheckoutFlowEnabled ? "flow" : "option_list",
        body,
      });
      const flow = await sendBuyerCheckoutFlowLaunch(
        db,
        input,
        existing?.query ?? "Mixed cart recovery",
        recommendations,
        {
          body: responseComposition?.body ?? body,
          recoveryItems: resolved.map((item) => ({ productVariantId: item.selected.variantId, quantity: item.quantity })),
          failureFallback: sellerFirstCartRecoveryMessage(resolved),
        },
      );
      return {
        buyerDiscovery: {
          ...(existing ?? { step: "results" as const }),
          recommendations,
          mixedCartRecovery: mixedCartRecoveryGroups(resolved),
        },
        state: "buyer_catalog_cart_split_required",
        outboundMessage: flow ?? await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerFirstCartRecoveryMessage(resolved), input.now),
        recommendations,
        responseComposition,
      };
    }
    const mutated = await executeRegisteredConversationAction({
      tool: "update_buyer_cart",
      authorization: { kind: "verified_buyer", actorUserId: input.user.id, idempotencyKey: input.event.providerMessageId },
      execute: async () => await replaceActiveBuyerCart(db, {
        buyerId: input.user.id,
        merchantId: resolved[0]!.selected.merchantId,
        sourceChannel: "whatsapp",
        items: resolved.map((item) => ({ productVariantId: item.selected.variantId, quantity: item.quantity })),
      }),
      summarize: (cart) => ({
        authorization: { kind: "verified_buyer", chatSessionId: input.session.id, actorUserId: input.user.id, subjectBuyerId: input.user.id, idempotencyKey: input.event.providerMessageId },
        cartId: cart.id,
        cartVersion: cart.version,
        merchantId: cart.merchantId,
        status: cart.status,
        itemCount: cart.items.reduce((sum, item) => sum + item.quantity, 0),
        productCount: cart.items.length,
        subtotal: cart.subtotal,
        currency: cart.currency,
        items: cart.items.map((item) => ({ productId: item.productId, variantId: item.productVariantId, quantity: item.quantity, unitPrice: item.unitPrice })),
      }),
    });
    const cart = mutated.value;
    const { retailerId, quantity, selected } = resolved[0]!;
    const recommendations = resolved.map((item) => item.selected);
    const resultMetadata = existing ?? { step: "results" as const, recommendations };
    const pendingCatalogOrder = {
      cartId: cart.id,
      cartVersion: cart.version,
      catalogId: catalogOrder.catalogId,
      retailerId,
      variantId: selected.variantId,
      quantity,
      items: resolved.map((item) => ({ retailerId: item.retailerId, variantId: item.selected.variantId, quantity: item.quantity })),
    };
    const itemCount = cart.items.reduce((sum, item) => sum + item.quantity, 0);
    const cartDescription = cart.items.length === 1
      ? `${quantity} × ${selected.title}`
      : `${itemCount} units across ${cart.items.length} products`;
    const checkoutMetadata: BuyerDiscoveryMetadata = {
      ...resultMetadata,
      recommendations,
      step: "address",
      selectedProductId: selected.productId,
      selectedVariantId: selected.variantId,
      pendingCatalogOrder,
      pendingActionId: undefined,
      checkoutDraftActionId: undefined,
    };
    const unifiedCheckoutBody = `Your cart is saved: ${cartDescription}. Complete delivery, payment method, and review in one checkout.`;
    const unifiedCheckout = await sendBuyerCheckoutFlowLaunch(
      db,
      input,
      existing?.query ?? selected.title,
      recommendations,
      {
        body: unifiedCheckoutBody,
        buttonText: "Checkout",
        checkoutItems: pendingCatalogOrder.items.map((item) => ({ productVariantId: item.variantId, quantity: item.quantity })),
        failureFallback: checkoutFlowFailureFallbackMessage(cartDescription),
      },
    );
    if (unifiedCheckout) {
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_address_required",
        groundedFacts: [{ source: "tool", sourceId: "update_buyer_cart", kind: "buyer_cart", value: mutated.execution.result }],
        recovery: "resume_checkout",
        nextStep: "open_buyer_checkout_flow",
        surface: "flow",
        body: unifiedCheckoutBody,
      });
      return {
        buyerDiscovery: checkoutMetadata,
        state: "buyer_checkout_details_pending",
        outboundMessage: unifiedCheckout,
        recommendations,
        selectedRecommendation: selected,
        cart,
        toolExecutions: [mutated.execution],
        responseComposition,
      };
    }
    if (input.buyerCheckoutFlowEnabled || !input.addressFlowId) {
      const body = "Checkout is temporarily unavailable, but your cart is saved. Resume checkout or get help.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [{ source: "runtime", sourceId: "buyer_checkout_flow", kind: "checkout_flow_unavailable", value: { cartId: cart.id, cartVersion: cart.version } }],
        recovery: "resume_checkout",
        nextStep: "retry_checkout",
        surface: "buttons",
        body,
      });
      return {
        buyerDiscovery: checkoutMetadata,
        state: "buyer_checkout_flow_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, checkoutFlowFailureFallbackMessage(cartDescription), input.now),
        recommendations,
        selectedRecommendation: selected,
        cart,
        toolExecutions: [mutated.execution],
        responseComposition,
      };
    }
    const body = `Your cart has ${cartDescription}. Add the delivery address to continue.`;
    const deliveryFailureFallback = addressFlowFailureFallbackMessage(cartDescription);
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "checkout_address_required",
      groundedFacts: [{ source: "tool", sourceId: "update_buyer_cart", kind: "buyer_cart", value: mutated.execution.result }],
      recovery: "resume_checkout",
      nextStep: "add_delivery_address",
      surface: "flow",
      body,
    });
    return {
      buyerDiscovery: checkoutMetadata,
      state: "buyer_order_address_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, whatsappFlowMessage(
        responseComposition?.body ?? body,
        "Add address",
        input.addressFlowId,
        deliveryAddressFlowToken({
          secret: input.flowTokenSecret,
          session: input.session,
          user: input.user,
          subjectType: "cart",
          subjectId: cart.id,
          legacyToken: `address:${input.session.id}:${selected.variantId}`,
          now: input.now,
        }),
        DELIVERY_ADDRESS_FLOW_START_SCREEN,
        "Delivery is assumed unless you ask for pickup.",
        deliveryFailureFallback,
      ), input.now),
      recommendations,
      selectedRecommendation: selected,
      cart,
      toolExecutions: [mutated.execution],
      responseComposition,
    };
  }

  if (input.event.flowResponse?.flow_type === "address" && existing?.step === "address" && existing.pendingCatalogOrder) {
    const pendingCatalogOrder = existing.pendingCatalogOrder;
    const pendingItems = pendingCatalogOrder.items ?? [{
      retailerId: pendingCatalogOrder.retailerId,
      variantId: pendingCatalogOrder.variantId,
      quantity: pendingCatalogOrder.quantity,
    }];
    const selectedItems = pendingItems.map((item) => ({
      quantity: item.quantity,
      selected: existing.recommendations?.find((recommendation) => recommendation.variantId === item.variantId),
    }));
    const selected = selectedItems[0]?.selected;
    if (!selected) throw new Error("The product linked to this address form is no longer available.");
    if (selectedItems.some((item) => !item.selected)) throw new Error("A product linked to this address form is no longer available.");
    const response = input.event.flowResponse;
    const stagedAddress: StagedDeliveryAddress = {
      recipientName: required(response.recipient_name, "Recipient name"),
      phoneNumber: input.user.phoneNumber,
      line1: required(response.line1, "Street address"),
      line2: optional(response.line2),
      city: required(response.city, "City"),
      state: required(response.state, "State"),
      country: optional(response.country) ?? "Nigeria",
      landmark: optional(response.landmark),
      ...(existing.pendingLocation ? { latitude: existing.pendingLocation.latitude, longitude: existing.pendingLocation.longitude } : {}),
      deliveryInstructions: optional(response.delivery_instructions),
      preferredDeliveryWindow: (optional(response.delivery_window) as StagedDeliveryAddress["preferredDeliveryWindow"]) ?? "earliest_available",
    };
    const merchant = await getMerchant(db, selected.merchantId);
    const canQuote = Boolean(input.logisticsProvider && merchant.pickupAddressId);

    if (!canQuote) {
      await recordFlowSubmission(db, {
        providerMessageId: input.event.providerMessageId,
        flowId: input.addressFlowId,
        flowToken: response.flow_token,
        flowType: "address",
        userId: input.user.id,
        status: "staged_quote_unavailable",
        payload: { ...response, phone_number: "[WHATSAPP SESSION]" },
        now: input.now,
      });
      const body = "I saved no address or order. A current courier quote is unavailable because the seller's pickup details or live delivery service is not ready. Please try another product or try again later.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [{ source: "runtime", sourceId: "get_delivery_options", kind: "delivery_quote_unavailable", value: { logisticsProviderAvailable: Boolean(input.logisticsProvider), pickupAddressAvailable: Boolean(merchant.pickupAddressId), commerceWritesCreated: false } }],
        recovery: "resume_checkout",
        nextStep: "retry_checkout",
        surface: "text",
        body,
      });
      return {
        buyerDiscovery: existing,
        state: "buyer_delivery_quote_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        recommendations: existing.recommendations,
        selectedRecommendation: selected,
        responseComposition,
      };
    }

    try {
      const accepted = await executeRegisteredConversationAction({
        tool: "accept_checkout_quote",
        authorization: { kind: "verified_buyer", actorUserId: input.user.id, idempotencyKey: input.event.providerMessageId },
        execute: async () => await stagePendingPlaceOrderAction(db, {
          session: input.session,
          user: input.user,
          selected,
          quantity: pendingCatalogOrder.quantity,
          items: selectedItems as Array<{ selected: BuyerRecommendation; quantity: number }>,
          cartId: pendingCatalogOrder.cartId,
          cartVersion: pendingCatalogOrder.cartVersion,
          stagedAddress,
          logisticsProvider: input.logisticsProvider!,
          pickupAddressId: merchant.pickupAddressId!,
          actionReference: input.event.providerMessageId,
          now: input.now,
        }),
        summarize: (action) => ({
          authorization: { kind: "verified_buyer", chatSessionId: input.session.id, actorUserId: input.user.id, subjectBuyerId: input.user.id, idempotencyKey: input.event.providerMessageId },
          actionId: action.id,
          payloadDigest: action.payloadDigest,
          ...(action.payload.cartId ? { cartId: action.payload.cartId } : {}),
          ...(action.payload.cartVersion === undefined ? {} : { cartVersion: action.payload.cartVersion }),
          addressPresent: true as const,
          deliveryArea: { city: action.payload.stagedAddress.city, state: action.payload.stagedAddress.state, country: action.payload.stagedAddress.country },
          quote: {
            provider: action.payload.deliveryQuote.provider,
            service: action.payload.deliveryQuote.service,
            fee: action.payload.deliveryQuote.fee,
            currency: action.payload.deliveryQuote.currency,
            promisedDeliveryWindow: action.payload.deliveryQuote.promisedDeliveryWindow,
            expiresAt: action.payload.deliveryQuote.expiresAt,
          },
          total: action.payload.total,
          currency: action.payload.currency,
          readyForConfirmation: true as const,
        }),
      });
      const action = accepted.value;
      await recordFlowSubmission(db, {
        providerMessageId: input.event.providerMessageId,
        flowId: input.addressFlowId,
        flowToken: response.flow_token,
        flowType: "address",
        userId: input.user.id,
        status: "staged_pending_confirmation",
        payload: { ...response, phone_number: "[WHATSAPP SESSION]" },
        now: input.now,
      });
      if (input.paymentFlowId && input.paymentProvider?.name === "paystack") {
        const body = `Choose how to pay ${formatNaira(action.payload.total)} for this checkout. Pay with Transfer keeps the provider-issued account and payment status inside WhatsApp.`;
        const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
          purpose: "checkout_confirmation",
          groundedFacts: [{ source: "tool", sourceId: "accept_checkout_quote", kind: "checkout_staged", value: accepted.execution.result }],
          recovery: "review_confirmation",
          nextStep: "continue_checkout",
          surface: "flow",
          body,
        });
        return {
          buyerDiscovery: { ...existing, step: "payment", paymentMethod: undefined, pendingActionId: action.id },
          state: "buyer_payment_method_pending",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, whatsappFlowMessage(
            responseComposition?.body ?? body,
            "Choose payment",
            input.paymentFlowId,
            paymentMethodFlowToken({
              secret: required(input.flowTokenSecret, "WhatsApp Flow token secret"),
              session: input.session,
              user: input.user,
              action,
              now: input.now,
            }),
            PAYMENT_METHOD_FLOW_START_SCREEN,
            "No payment is confirmed until Neo receives the signed provider webhook.",
          ), input.now),
          recommendations: existing.recommendations,
          selectedRecommendation: selected,
          toolExecutions: [accepted.execution],
          responseComposition,
        };
      }
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_confirmation",
        groundedFacts: [{ source: "tool", sourceId: "accept_checkout_quote", kind: "checkout_staged", value: accepted.execution.result }],
        recovery: "review_confirmation",
        nextStep: "confirm_or_cancel",
        surface: "buttons",
        body: pendingOrderConfirmationBody(action),
      });
      return {
        buyerDiscovery: { ...existing, step: "confirm", pendingActionId: action.id },
        state: "buyer_order_confirmation_pending",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, pendingOrderConfirmationMessage(action, undefined, responseComposition?.body), input.now),
        recommendations: existing.recommendations,
        selectedRecommendation: selected,
        toolExecutions: [accepted.execution],
        responseComposition,
      };
    } catch (error) {
      await recordFlowSubmission(db, {
        providerMessageId: input.event.providerMessageId,
        flowId: input.addressFlowId,
        flowToken: response.flow_token,
        flowType: "address",
        userId: input.user.id,
        status: "staged_quote_unavailable",
        payload: { ...response, phone_number: "[WHATSAPP SESSION]" },
        now: input.now,
      });
      const safeReason = safeDeliveryQuoteError(error);
      const body = `I saved no address or order. I could not get a current courier quote: ${safeReason}`;
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [{ source: "tool", sourceId: "get_delivery_options", kind: "delivery_quote_blocked", value: { reason: safeReason, commerceWritesCreated: false } }],
        recovery: "resume_checkout",
        nextStep: "retry_checkout",
        surface: "text",
        body,
      });
      return {
        buyerDiscovery: existing,
        state: "buyer_delivery_quote_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        recommendations: existing.recommendations,
        selectedRecommendation: selected,
        responseComposition,
      };
    }
  }

  const selected = await selectedBuyerRecommendation(db, existing);

  if (existing?.step === "results" && existing.recommendations?.length && isBuyerDiscoveryFlowRequest(answer ?? "")) {
    const fallback = buyerRecommendationListMessage(
      "Your current matches are still available. Choose one below or send another product search.",
      existing.recommendations,
    );
    const flow = await sendBuyerCheckoutFlowLaunch(
      db,
      input,
      existing.query ?? input.commerceState.buyer.productQuery ?? "Selected products",
      existing.recommendations,
      {
        body: "Compare up to three current offers or change the filters before choosing one.",
        failureFallback: fallback,
      },
    );
    return {
      buyerDiscovery: existing,
      state: flow ? "buyer_checkout_discovery_flow_pending" : "buyer_discovery_results",
      outboundMessage: flow ?? await insertOutboundWhatsAppMessage(db, input.session, input.provider, fallback, input.now),
      recommendations: existing.recommendations,
    };
  }

  if ((isCheckoutRetryRequest(answer ?? "") || (input.buyerCheckoutFlowEnabled && isCartSubmissionFollowUp(answer))) && selected) {
    const pendingItems = existing?.pendingCatalogOrder?.items?.map((item) => ({ productVariantId: item.variantId, quantity: item.quantity }))
      ?? (existing?.pendingCatalogOrder ? [{ productVariantId: existing.pendingCatalogOrder.variantId, quantity: existing.pendingCatalogOrder.quantity }] : undefined);
    const retryRecommendations = pendingItems?.length
      ? (await Promise.all(pendingItems.map((item) => buyerRecommendationForVariant(db, item.productVariantId))))
        .filter((recommendation): recommendation is BuyerRecommendation => Boolean(recommendation))
      : [selected];
    const hasCurrentCart = Boolean(pendingItems?.length && retryRecommendations.length === pendingItems.length);
    const description = hasCurrentCart
      ? pendingItems!.length === 1
        ? `${pendingItems![0]!.quantity} × ${retryRecommendations[0]!.title}`
        : `${pendingItems!.reduce((total, item) => total + item.quantity, 0)} units across ${pendingItems!.length} products`
      : selected.title;
    const flowBody = hasCurrentCart
      ? `Your cart is saved: ${description}. Resume delivery, payment method, and review in one checkout.`
      : `Your selection is saved: ${selected.title} at ${formatNaira(selected.price)}. Continue securely inside WhatsApp.`;
    const flow = await sendBuyerCheckoutFlowLaunch(db, input, existing?.query ?? selected.title, retryRecommendations, {
      body: flowBody,
      buttonText: hasCurrentCart ? "Checkout" : undefined,
      ...(hasCurrentCart
        ? { checkoutItems: pendingItems, checkoutDraftActionId: existing?.checkoutDraftActionId }
        : { recoveryItems: [{ productVariantId: selected.variantId, quantity: 1 }] }),
      failureFallback: hasCurrentCart ? checkoutFlowFailureFallbackMessage(description) : buyerCheckoutRetryMessage(selected),
    });
    if (flow) {
      return {
        buyerDiscovery: {
          ...existing,
          step: hasCurrentCart ? "address" : "selected",
          selectedProductId: selected.productId,
          selectedVariantId: selected.variantId,
        },
        state: "buyer_checkout_details_pending",
        outboundMessage: flow,
        recommendations: existing?.recommendations ?? [selected],
        selectedRecommendation: selected,
      };
    }
    return {
      buyerDiscovery: existing ?? { step: "selected", recommendations: [selected], selectedProductId: selected.productId, selectedVariantId: selected.variantId },
      state: "buyer_checkout_flow_unavailable",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        hasCurrentCart ? checkoutFlowFailureFallbackMessage(description) : buyerCheckoutRetryMessage(selected),
        input.now,
      ),
      recommendations: existing?.recommendations ?? [selected],
      selectedRecommendation: selected,
    };
  }

  if (isCartSubmissionFollowUp(answer) && selected && existing?.step === "address" && existing.pendingCatalogOrder && input.addressFlowId) {
    const pendingItems = existing.pendingCatalogOrder.items ?? [{ quantity: existing.pendingCatalogOrder.quantity }];
    const itemCount = pendingItems.reduce((sum, item) => sum + item.quantity, 0);
    const description = pendingItems.length === 1 ? `${itemCount} × ${selected.title}` : `${itemCount} units across ${pendingItems.length} products`;
    const body = `I received your cart: ${description}. Add the delivery address to continue.`;
    const deliveryFailureFallback = addressFlowFailureFallbackMessage(description);
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "checkout_address_required",
      groundedFacts: [{ source: "session", sourceId: existing.pendingCatalogOrder.cartId ?? "pending_catalogue_cart", kind: "pending_catalogue_cart", value: { cartId: existing.pendingCatalogOrder.cartId, cartVersion: existing.pendingCatalogOrder.cartVersion, itemCount, productCount: pendingItems.length } }],
      recovery: "resume_checkout",
      nextStep: "add_delivery_address",
      surface: "flow",
      body,
    });
    return {
      buyerDiscovery: existing,
      state: "buyer_order_address_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, whatsappFlowMessage(
        responseComposition?.body ?? body,
        "Add address",
        input.addressFlowId,
        deliveryAddressFlowToken({
          secret: input.flowTokenSecret,
          session: input.session,
          user: input.user,
          subjectType: "cart",
          subjectId: existing.pendingCatalogOrder.cartId,
          legacyToken: `address:${input.session.id}:${selected.variantId}`,
          now: input.now,
        }),
        DELIVERY_ADDRESS_FLOW_START_SCREEN,
        "Delivery is assumed unless you ask for pickup.",
        deliveryFailureFallback,
      ), input.now),
      recommendations: existing.recommendations,
      selectedRecommendation: selected,
      responseComposition,
    };
  }

  if (existing && isBuyerProductImageRequest(answer)) {
    const imageBody = selected
      ? existing.orderNumber ? `${selected.title} from order ${existing.orderNumber}.` : `${selected.title}.`
      : "Please choose one of the listed options, or send another search.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedWorkflowResponse({
          purpose: "product_image",
          groundedFacts: selected
            ? [selectedProductResponseFact(selected, existing.orderNumber ? "ordered_product" : "selected_product")]
            : [{ source: "session", sourceId: "current_recommendations", kind: "selection_missing", value: { recommendationCount: existing.recommendations?.length ?? 0 } }],
          recovery: selected ? "none" : "choose_exact_product",
          nextStep: selected ? (existing.orderNumber ? "pay_or_wait_for_link" : "add_to_cart") : "choose_exact_product",
          surface: selected && publicMediaUrl(selected.imageUrl, input.appUrl) ? "image" : selected ? "text" : (existing.recommendations?.length ?? 0) > 0 ? "option_list" : "text",
          body: selected && !publicMediaUrl(selected.imageUrl, input.appUrl) ? `I don't have a product photo for ${selected.title} yet.` : imageBody,
        })
      : undefined;
    return {
      buyerDiscovery: existing,
      state: existing.step === "ordered" ? "buyer_order_payment_pending" : "buyer_product_selected",
      outboundMessage: await sendSelectedProductImage(db, input, selected, existing.orderNumber, responseComposition?.body, existing.recommendations?.length ?? 0),
      recommendations: existing.recommendations,
      selectedRecommendation: selected,
      order: existing.orderId ? await getOrder(db, existing.orderId) : undefined,
      payment: existing.paymentId ? await getPayment(db, existing.paymentId) : undefined,
      responseComposition,
    };
  }

  if (existing?.step === "results" && existing.recommendations?.length && !existing.selectedVariantId && !input.selectionIndex && isContextualBuyerProductFollowUp(answer) && !input.structuredSearchRequested) {
    const nativeCatalogue = Boolean(input.metaCatalogId);
    const body = selectionRequiredBody(nativeCatalogue);
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedWorkflowResponse({
          purpose: "selection_required",
          groundedFacts: [{ source: "session", sourceId: "current_recommendations", kind: "selection_required", value: { recommendationCount: existing.recommendations.length, nativeCatalogue } }],
          recovery: "choose_exact_product",
          nextStep: "choose_exact_product",
          surface: nativeCatalogue ? "text" : "option_list",
          body,
        })
      : undefined;
    return {
      buyerDiscovery: existing,
      state: "buyer_selection_required",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, selectionRequiredMessage(nativeCatalogue, responseComposition?.body, existing.recommendations.length), input.now),
      recommendations: existing.recommendations,
      responseComposition,
    };
  }

  const mentioned = parseBuyerProductReference(answer);
  const otherOption = mentioned?.kind === "ordinal" ? existing?.recommendations?.[mentioned.index - 1] : undefined;
  const switchOffer = mentioned?.kind === "ordinal" && otherOption && otherOption.variantId !== selected?.variantId
    ? `To switch to ${otherOption.title}, reply ${mentioned.index}.` : undefined;
  const asksAboutPick = !switchOffer && isContextualBuyerProductFollowUp(answer);
  if (selected && existing && input.pickTurn && !input.pickTurn.position) {
    const body = asksAboutPick ? selectedProductContextBody(selected)
      : switchOffer ? `${selected.title} is still your choice. ${switchOffer}`
      : `${selected.title} is still your choice. Do you want to go on with it, or look for something else? If something else, tell me what to find.`;
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedWorkflowResponse({
          purpose: "product_context",
          groundedFacts: [selectedProductResponseFact(selected, "selected_product")],
          recovery: "none",
          nextStep: "add_to_cart",
          surface: asksAboutPick && publicMediaUrl(selected.imageUrl, input.appUrl) ? "image" : "text",
          body,
        })
      : undefined;
    return {
      buyerDiscovery: existing,
      state: "buyer_product_selected",
      outboundMessage: asksAboutPick
        ? await sendSelectedProductContextMessage(db, input, selected, responseComposition?.body ?? body)
        : await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
      recommendations: existing.recommendations,
      selectedRecommendation: selected,
      responseComposition,
    };
  }

  const pendingOrderNewSearch = existing?.step === "ordered" && answer && !isContextualBuyerProductFollowUp(answer)
    ? input.groundedResponseEnabled
      ? input.plannedRecommendations ?? []
      : rankBuyerRecommendations(await searchPublishedProducts(db, structuredSearchQuery ?? answer, 3))
    : [];

  if (existing?.step === "ordered" && existing.orderId && existing.paymentId && pendingOrderNewSearch.length === 0) {
    const order = await getOrder(db, existing.orderId);
    const payment = await getPayment(db, existing.paymentId);
    const paymentReply = paymentPendingReply(input.conversationAction);

    if (paymentReply) {
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_payment_pending",
        groundedFacts: orderPaymentResponseFacts(order, payment),
        recovery: "complete_payment",
        nextStep: "pay_or_wait_for_link",
        surface: responseSurfaceForContent(paymentReply),
        body: responseBodyForContent(paymentReply),
      });
      await insertOrderProductImage(db, input.session, input.provider, order, input.appUrl, input.now);
      return {
        buyerDiscovery: existing,
        state: "buyer_order_payment_pending",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, paymentReply, input.now),
        order,
        payment,
        responseComposition,
      };
    }

    const repeatPayment = repeatPaymentInstructionMessage(order, payment);
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "checkout_payment_pending",
      groundedFacts: orderPaymentResponseFacts(order, payment),
      recovery: "complete_payment",
      nextStep: "pay_or_wait_for_link",
      surface: responseSurfaceForContent(repeatPayment),
      body: responseBodyForContent(repeatPayment),
    });
    await insertOrderProductImage(db, input.session, input.provider, order, input.appUrl, input.now);
    return {
      buyerDiscovery: existing,
      state: "buyer_order_payment_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, repeatPayment, input.now),
      order,
      payment,
      responseComposition,
    };
  }

  const selectionIndex = input.pickTurn?.position ?? buyerSelectionIndex(answer, input.selectionIndex);

  if (existing && (existing.step === "results" || input.pickTurn?.position) && selectionIndex !== undefined) {
    const nativeRecommendationCount = existing.recommendations?.length ?? 0;
    const external = existing.externalRecommendations?.[selectionIndex - nativeRecommendationCount - 1];
    if (external) {
      try {
        if (!existing.supplyDemandLedgerId || !input.appUrl) throw new Error("External checkout is not available right now. Search again for a fresh option.");
        const offer = await selectExternalSupplyOffer(db, {
          buyerId: input.user.id,
          chatSessionId: input.session.id,
          demandLedgerEntryId: existing.supplyDemandLedgerId,
          supplyOfferId: external.supplyOfferId,
          now: input.now,
        });
        const route = await createExternalCheckoutRoute(db, { buyerId: input.user.id, chatSessionId: input.session.id, offer, appUrl: input.appUrl, now: input.now });
        const body = externalCheckoutBody(external);
        const responseComposition = input.groundedResponseEnabled
          ? composeGroundedWorkflowResponse({
              purpose: "external_checkout_route",
              groundedFacts: [{
                source: "tool",
                sourceId: offer.id,
                kind: "external_checkout_route",
                value: { provider: external.providerLabel, price: external.price, availability: external.availability, fetchedAt: external.fetchedAt },
              }],
              recovery: "refresh_search",
              nextStep: "continue_external_checkout",
              surface: "cta_url",
              body,
            })
          : undefined;
        return {
          buyerDiscovery: { ...existing, step: "selected" },
          state: "buyer_external_checkout_ready",
          outboundMessage: await insertOutboundWhatsAppMessage(
            db,
            input.session,
            input.provider,
            externalCheckoutMessage(responseComposition?.body ?? body, external.providerLabel, route.trackedUrl),
            input.now,
          ),
          recommendations: existing.recommendations,
          responseComposition,
        };
      } catch (error) {
        const body = error instanceof Error ? error.message : "That external option is no longer current. Search again for fresh options.";
        return {
          buyerDiscovery: existing,
          state: "buyer_external_checkout_unavailable",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(body), input.now),
          recommendations: existing.recommendations,
        };
      }
    }

    const selected = existing.recommendations?.[selectionIndex - 1];

    if (!selected) {
      if (input.groundedResponseEnabled) {
        const responseComposition = composeGroundedBuyerDiscoveryResponse({
          purpose: "selection_unavailable",
          requestedSelection: selectionIndex,
          availableSelectionCount: nativeRecommendationCount + (existing.externalRecommendations?.length ?? 0),
        });
        return {
          buyerDiscovery: existing,
          state: "buyer_discovery_results",
          outboundMessage: await insertOutboundWhatsAppMessage(
            db,
            input.session,
            input.provider,
            groundedSelectionRecoveryMessage(responseComposition, nativeRecommendationCount + (existing.externalRecommendations?.length ?? 0)),
            input.now,
          ),
          recommendations: existing.recommendations,
          responseComposition,
        };
      }
      return {
        buyerDiscovery: existing,
        state: "buyer_discovery_results",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, selectionRetryMessage(), input.now),
        recommendations: existing.recommendations,
      };
    }

    const checkoutBody = selectedProductCheckoutBody(selected);
    if (input.buyerCheckoutFlowEnabled) {
      await sendSelectedProductImage(db, input, selected, undefined, `${selected.title} · ${formatNaira(selected.price)}`, existing.recommendations?.length ?? 0);
      const flow = await sendBuyerCheckoutFlowLaunch(db, input, existing.query ?? selected.title, [selected], {
        body: checkoutBody,
        recoveryItems: [{ productVariantId: selected.variantId, quantity: 1 }],
        failureFallback: buyerCheckoutRetryMessage(selected),
      });
      if (flow) {
        return {
          buyerDiscovery: {
            ...existing,
            step: "selected",
            selectedProductId: selected.productId,
            selectedVariantId: selected.variantId,
          },
          state: "buyer_checkout_details_pending",
          outboundMessage: flow,
          recommendations: existing.recommendations,
          selectedRecommendation: selected,
        };
      }
      return {
        buyerDiscovery: {
          ...existing,
          step: "selected",
          selectedProductId: selected.productId,
          selectedVariantId: selected.variantId,
        },
        state: "buyer_checkout_flow_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, buyerCheckoutRetryMessage(selected), input.now),
        recommendations: existing.recommendations,
        selectedRecommendation: selected,
      };
    }

    const selectionBody = selectedProductContextBody(selected);
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedWorkflowResponse({
          purpose: "product_selected",
          groundedFacts: [selectedProductResponseFact(selected, "result_selection")],
          recovery: "resume_checkout",
          nextStep: "continue_checkout",
          surface: "text",
          body: selectionBody,
        })
      : undefined;
    return {
      buyerDiscovery: {
        ...existing,
        step: "selected",
        selectedProductId: selected.productId,
        selectedVariantId: selected.variantId,
      },
      state: "buyer_checkout_details_pending",
      outboundMessage: await sendSelectedProductContextMessage(db, input, selected, responseComposition?.body ?? selectionBody),
      recommendations: existing.recommendations,
      selectedRecommendation: selected,
      responseComposition,
    };
  }

  if (!answer) {
    const listed = await listedCatalogue(db, input.now);
    const question = listed.productCount ? ASK_WHAT_TO_BUY_OR_BROWSE : ASK_WHAT_TO_BUY;
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedBuyerDiscoveryResponse({
          purpose: "clarification",
          question,
          offersCategoryChoices: listed.productCount > 0,
        })
      : undefined;
    return {
      buyerDiscovery: { step: "results", recommendations: [] },
      state: "buyer_discovery_search",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, categoryBrowseMessage(listed, responseComposition?.body ?? question), input.now),
      responseComposition,
    };
  }

  if (isGroupDealSearch(answer)) {
    const availableDeals = input.plannedGroupDeals ?? [];
    const deal = /\bverified\b/i.test(answer)
      ? availableDeals.find((candidate) => candidate.merchant.verificationStatus === "verified")
      : availableDeals[0];

    if (deal) {
      const body = groupDealBody(deal);
      const responseComposition = input.groundedResponseEnabled
        ? composeGroundedWorkflowResponse({
            purpose: "group_deal_result",
            groundedFacts: [groupDealResponseFact(deal, structuredSearchQuery ?? answer)],
            recovery: "none",
            nextStep: "continue_checkout",
            surface: "buttons",
            body,
          })
        : undefined;
      return {
          buyerDiscovery: { step: "results", query: answer, recommendations: [] },
          state: "buyer_discovery_group_deal",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, groupDealMessage(deal, input.appUrl, responseComposition?.body), input.now),
          recommendations: [],
          responseComposition,
        };
    }
    const noDealBody = "I couldn't find an active group deal for that yet. Try another product or type “browse categories”.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedWorkflowResponse({
          purpose: "group_deal_no_results",
          groundedFacts: [{ source: "tool", sourceId: "search_active_group_deals", kind: "group_deal_no_results", value: { query: structuredSearchQuery ?? answer, resultCount: 0 } }],
          recovery: "change_search_or_browse",
          nextStep: "change_search_or_browse",
          surface: "text",
          body: noDealBody,
        })
      : undefined;
    return {
          buyerDiscovery: { step: "results", query: answer, recommendations: [] },
          state: "buyer_discovery_no_results",
          outboundMessage: await insertOutboundWhatsAppMessage(
            db,
            input.session,
            input.provider,
            textInputPrompt(responseComposition?.body ?? noDealBody),
            input.now,
          ),
          recommendations: [],
          responseComposition,
        };
  }

  const searchQuery = structuredSearchQuery ?? answer;
  const searchExecution = input.readToolExecutions.find((execution) => execution.tool === "search_products");
  const groundedSearch = groundedCatalogueSearchResult(searchExecution);
  if (input.groundedResponseEnabled && !groundedSearch) {
    const responseComposition = composeGroundedBuyerDiscoveryResponse({
      purpose: "tool_unavailable",
      tool: "search_products",
      blocker: searchExecution?.blocker ?? (searchExecution?.status === "executed" ? "search_tool_result_invalid" : "search_tool_not_executed"),
      query: searchQuery,
    });
    return {
      buyerDiscovery: existing ?? { step: "results", query: searchQuery, recommendations: [] },
      state: "buyer_discovery_tool_unavailable",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition.body), input.now),
      recommendations: existing?.recommendations ?? [],
      responseComposition,
    };
  }
  const recommendations = pendingOrderNewSearch.length > 0
    ? pendingOrderNewSearch
    : input.plannedRecommendations ?? (input.groundedResponseEnabled ? [] : rankBuyerRecommendations(await searchPublishedProducts(db, searchQuery, 3)));

  if (input.groundedResponseEnabled && groundedSearch && !sameStringSet(
    recommendations.map((recommendation) => recommendation.variantId),
    groundedSearch.matches.map((match) => match.variantId),
  )) {
    const responseComposition = composeGroundedBuyerDiscoveryResponse({
      purpose: "tool_unavailable",
      tool: "search_products",
      blocker: "search_result_projection_mismatch",
      query: groundedSearch.query,
    });
    return {
      buyerDiscovery: existing ?? { step: "results", query: groundedSearch.query, recommendations: [] },
      state: "buyer_discovery_tool_unavailable",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition.body), input.now),
      recommendations: existing?.recommendations ?? [],
      responseComposition,
    };
  }

  const externalRecommendations = input.plannedExternalRecommendations ?? [];
  if (recommendations.length > 0 && externalRecommendations.length > 0) {
    const comparisonNativeRecommendations = recommendations.slice(0, 3);
    const comparisonExternalRecommendations = externalRecommendations.slice(0, 3);
    const body = supplyComparisonBody(searchQuery, comparisonNativeRecommendations, comparisonExternalRecommendations);
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedWorkflowResponse({
          purpose: "external_supply_results",
          groundedFacts: [{
            source: "tool",
            sourceId: input.supplyDemandLedgerId ?? "external_supply",
            kind: "supply_comparison_matches",
            value: {
              query: searchQuery,
              nativeResultCount: comparisonNativeRecommendations.length,
              externalOffers: comparisonExternalRecommendations.map((offer) => ({ provider: offer.providerLabel, title: offer.title, price: offer.price, availability: offer.availability, fetchedAt: offer.fetchedAt })),
            },
          }],
          recovery: "refresh_search",
          nextStep: "compare_and_select",
          surface: "option_list",
          body,
        })
      : undefined;
    return {
      buyerDiscovery: {
        step: "results",
        query: searchQuery,
        recommendations: comparisonNativeRecommendations,
        externalRecommendations: comparisonExternalRecommendations,
        ...(input.supplyDemandLedgerId ? { supplyDemandLedgerId: input.supplyDemandLedgerId } : {}),
      },
      state: "buyer_supply_comparison_results",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        supplyComparisonMessage(responseComposition?.body ?? body, comparisonNativeRecommendations, comparisonExternalRecommendations),
        input.now,
      ),
      recommendations: comparisonNativeRecommendations,
      responseComposition,
    };
  }

  if (recommendations.length === 0 && externalRecommendations.length > 0) {
    const body = externalSupplyResultsBody(searchQuery, externalRecommendations);
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedWorkflowResponse({
          purpose: "external_supply_results",
          groundedFacts: [{
            source: "tool",
            sourceId: input.supplyDemandLedgerId ?? "external_supply",
            kind: "external_supply_matches",
            value: {
              query: searchQuery,
              nativeResultCount: 0,
              offers: externalRecommendations.map((offer) => ({ provider: offer.providerLabel, title: offer.title, price: offer.price, availability: offer.availability, fetchedAt: offer.fetchedAt })),
            },
          }],
          recovery: "refresh_search",
          nextStep: "compare_and_select",
          surface: "option_list",
          body,
        })
      : undefined;
    return {
      buyerDiscovery: {
        step: "results",
        query: searchQuery,
        recommendations: [],
        externalRecommendations,
        ...(input.supplyDemandLedgerId ? { supplyDemandLedgerId: input.supplyDemandLedgerId } : {}),
      },
      state: "buyer_external_supply_results",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        externalSupplyRecommendationsMessage(responseComposition?.body ?? body, externalRecommendations),
        input.now,
      ),
      recommendations,
      responseComposition,
    };
  }

  if (recommendations.length === 0) {
    const offerAvailabilityAlert = Boolean(input.retentionSavedIntentsEnabled && input.retentionAlertsEnabled);
    const listed = offerAvailabilityAlert ? undefined : await listedCatalogue(db, input.now);
    // With alerts on, "Notify me" already leads to the private request.
    const saveOffer = input.savedRequestOffer && listed ? randomUUID() : undefined;
    const recovery = (body: string) => withSaveRequest(noStockRecoveryMessage(body, listed), saveOffer);
    // The buyer's own words are kept apart from the search, which drops punctuation and may add a formatted cap.
    const words = input.event.messageType === "text" ? input.event.body?.trim().slice(0, 500) : undefined;
    const offered = saveOffer ? { saveOffer: { id: saveOffer, query: searchQuery, ...(words ? { words } : {}) } } : {};
    if (input.groundedResponseEnabled) {
      const responseComposition = composeGroundedBuyerDiscoveryResponse({
        purpose: "catalogue_no_results",
        query: groundedSearch?.query ?? searchQuery,
        matches: [],
        semanticDelta: input.acceptedSemanticDelta,
        policyNotice: input.dialoguePolicyNotice,
        nativeCatalogue: false,
        browseAvailable: offerAvailabilityAlert || Boolean(listed?.productCount),
      });
      return {
        buyerDiscovery: { step: "results", query: groundedSearch?.query ?? searchQuery, recommendations, ...offered },
        state: "buyer_discovery_no_results",
        outboundMessage: await insertOutboundWhatsAppMessage(
          db,
          input.session,
          input.provider,
          recovery(responseComposition.body),
          input.now,
        ),
        recommendations,
        responseComposition,
      };
    }
    return {
      buyerDiscovery: { step: "results", query: searchQuery, recommendations, ...offered },
      state: "buyer_discovery_no_results",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        recovery(withDialoguePolicyNotice(input.dialoguePolicyNotice, noInStockMatchMessage(searchQuery))),
        input.now,
      ),
      recommendations,
    };
  }

  if (input.groundedResponseEnabled) {
    const nativeMappings = input.metaCatalogId
      ? await syncedMetaCatalogItems(db, recommendations.map((recommendation) => recommendation.variantId), input.metaCatalogId)
      : [];
    const nativeCatalogue = Boolean(input.metaCatalogId) && nativeMappings.length === recommendations.length;
    const responseComposition = composeGroundedBuyerDiscoveryResponse({
      purpose: "catalogue_results",
      query: groundedSearch?.query ?? searchQuery,
      matches: groundedSearch?.matches ?? [],
      semanticDelta: input.acceptedSemanticDelta,
      policyNotice: input.dialoguePolicyNotice,
      nativeCatalogue,
      buyerCheckoutFlowAvailable: Boolean(input.buyerCheckoutFlowEnabled && input.buyerCheckoutFlowId && input.flowTokenSecret),
      deliveryQuoteBlocked: input.deliveryQuoteBlocked,
    });
    return {
      buyerDiscovery: { step: "results", query: groundedSearch?.query ?? searchQuery, recommendations },
      state: "buyer_discovery_results",
      outboundMessage: await sendGroundedBuyerRecommendationMessages(
        db,
        input,
        recommendations,
        responseComposition,
        nativeCatalogue ? nativeMappings.map((mapping) => mapping.productRetailerId) : undefined,
      ),
      recommendations,
      responseComposition,
    };
  }

  return {
    buyerDiscovery: { step: "results", query: searchQuery, recommendations },
    state: "buyer_discovery_results",
    outboundMessage: await sendBuyerRecommendationMessages(db, input, recommendations, input.deliveryQuoteBlocked, input.dialoguePolicyNotice),
    recommendations,
  };
}

function noInStockMatchMessage(query: string): string {
  const requested = query.trim().replace(/\s+/g, " ");
  return `I couldn’t find ‘${shortText(requested, 80)}’ in stock right now.`;
}

/** The availability-alert offer when alerts are on (no catalogue given), otherwise the live category menu. */
function noStockRecoveryMessage(body: string, listed: CatalogueOverview | undefined): WhatsAppOutboundMessageContent {
  return listed
    ? categoryBrowseMessage(listed, body)
    : interactiveButtons(`${body}\n\nWould you like Neo to notify you when this becomes available?`, [
        { id: "Notify me", title: "Notify me" },
        { id: "No thanks", title: "No thanks" },
      ]);
}

/** Adds the private "Save request" button to a no-result menu, inside WhatsApp's ten rows. */
export function withSaveRequest(content: WhatsAppOutboundMessageContent, offerId: string | undefined): WhatsAppOutboundMessageContent {
  if (!offerId) return content;
  const save = { id: `saved-request:offer:${offerId}`, title: "Save request" };
  if (typeof content === "string") return interactiveButtons(content, [save]);
  const menu = content.messageType === "interactive" ? content.interactive : undefined;
  if (menu?.type !== "list") return interactiveButtons(content.body ?? "", [save]);
  const [first, ...rest] = menu.sections;
  const extra = menu.sections.reduce((total, section) => total + section.rows.length, 0) - 9;
  // Deals stays last; only a ninth category makes room, and it can still be typed.
  const rows = extra > 0 ? [...first!.rows.slice(0, -1 - extra), first!.rows.at(-1)!] : first!.rows;
  return { ...content, interactive: { ...menu, sections: [{ ...first!, rows }, ...rest, { title: "Keep looking", rows: [save] }] } } as WhatsAppOutboundMessageContent;
}

async function stagePendingPlaceOrderAction(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    user: UserRecord;
    selected: BuyerRecommendation;
    quantity: number;
    /** `current` is the read `selected` and `changes` were made from. A second read could record something the buyer was never told. */
    items?: Array<{ selected: BuyerRecommendation; quantity: number; current?: CatalogueSearchResult }>;
    cartId?: string;
    cartVersion?: number;
    stagedAddress: StagedDeliveryAddress;
    logisticsProvider?: LogisticsProvider;
    pickupAddressId: string;
    actionReference: string;
    now: string;
    deliveryQuote?: PendingPlaceOrderPayload["deliveryQuote"];
    changes?: PendingPlaceOrderPayload["changes"];
  },
): Promise<PendingActionRecord<PendingPlaceOrderPayload>> {
  const requested: NonNullable<typeof input.items> = input.items ?? [{ selected: input.selected, quantity: input.quantity }];
  const stagedItems = [];
  for (const item of requested) {
    const variant = item.current?.variant ?? await getProductVariant(db, item.selected.variantId);
    if (variant.availableForSale < item.quantity) throw new Error(`${item.selected.title} no longer has the requested quantity in stock.`);
    stagedItems.push({ selected: item.selected, quantity: item.quantity, variant, reviewed: await reviewedItemDetails(db, item.selected, item.current) });
  }
  if (new Set(stagedItems.map((item) => item.selected.merchantId)).size !== 1
    || new Set(stagedItems.map((item) => item.selected.storeId)).size !== 1) {
    throw new Error("Every checkout item must belong to one shop.");
  }
  const variant = stagedItems[0]!.variant;
  const subtotal = stagedItems.reduce((sum, item) => sum + item.variant.price * item.quantity, 0);
  if (!input.deliveryQuote && !input.logisticsProvider) throw new Error("A current logistics provider is required before staging checkout.");
  const deliveryQuote = input.deliveryQuote ?? await quotePendingOrderDelivery(db, {
    provider: input.logisticsProvider!,
    actionReference: input.actionReference,
    pickupAddressId: input.pickupAddressId,
    delivery: input.stagedAddress,
    productVariantId: variant.id,
    quantity: input.quantity,
    items: stagedItems.map((item) => ({ productVariantId: item.variant.id, quantity: item.quantity })),
    subtotal,
    currency: "NGN",
    now: input.now,
  });
  const totals = calculateOrderTotals({ items: stagedItems.map((item) => ({ price: item.variant.price, quantity: item.quantity })), deliveryFee: deliveryQuote.fee });
  const payload: PendingPlaceOrderPayload = {
    cartId: input.cartId,
    cartVersion: input.cartVersion,
    buyerId: input.user.id,
    merchantId: input.selected.merchantId,
    storeId: input.selected.storeId,
    productId: input.selected.productId,
    productVariantId: variant.id,
    productTitle: input.selected.title,
    quantity: input.quantity,
    stagedAddress: input.stagedAddress,
    deliveryQuote,
    subtotal: totals.subtotal,
    deliveryFee: totals.deliveryFee,
    serviceFee: totals.serviceFee,
    discount: totals.discount,
    total: totals.total,
    currency: "NGN",
    priceVersion: { unitPrice: variant.price, variantUpdatedAt: variant.updatedAt },
    stockVersion: { availableForSale: variant.availableForSale, variantUpdatedAt: variant.updatedAt },
    items: stagedItems.map((item) => ({
      productId: item.selected.productId,
      productVariantId: item.variant.id,
      productTitle: item.selected.title,
      quantity: item.quantity,
      unitPrice: item.variant.price,
      variantUpdatedAt: item.variant.updatedAt,
      availableForSale: item.variant.availableForSale,
      reviewed: item.reviewed,
    })),
    ...(input.changes?.length ? { changes: input.changes } : {}),
    expiresAt: deliveryQuote.expiresAt,
  };

  return await createPendingPlaceOrderAction(db, {
    chatSessionId: input.session.id,
    actorUserId: input.user.id,
    payload,
    displayedSummary: checkoutReviewBody(payload),
    now: input.now,
  });
}

async function advancePendingOrderConfirmation(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    user: UserRecord;
    provider: WhatsAppProvider;
    paymentProvider?: PaymentProvider;
    paymentDeliveryMode?: DeliveryMode;
    paymentFlowId?: string;
    flowTokenSecret?: string;
    logisticsProvider?: LogisticsProvider;
    automatedCommerceWritesEnabled: boolean;
    stagingCommerceEnv?: RuntimeEnv;
    groundedResponseEnabled: boolean;
    appUrl?: string;
    event: WhatsAppInboundWebhookEvent;
    now: string;
  },
  existing: BuyerDiscoveryMetadata | undefined,
  confirmation: { actionId: string; payloadDigest: string },
) {
  let action: PendingActionRecord<PendingPlaceOrderPayload>;
  try {
    action = await validatePendingActionConfirmation<PendingPlaceOrderPayload>(db, {
      actionId: confirmation.actionId,
      actionType: "place_order",
      chatSessionId: input.session.id,
      actorUserId: input.user.id,
      payloadDigest: confirmation.payloadDigest,
      now: input.now,
    });
    const stagingRefusal = await stagingCommerceWriteRefusal(db, input.stagingCommerceEnv, input.user.phoneNumber);
    if (stagingRefusal || !input.automatedCommerceWritesEnabled) {
      const prefix = stagingRefusal ?? "Automated order and payment creation is paused by Neo's production safety switch. Nothing was created.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_recovery",
        groundedFacts: [pendingCheckoutResponseFact(action, "commerce_writes_paused")],
        recovery: "review_confirmation",
        nextStep: "confirm_or_cancel",
        surface: "buttons",
        body: pendingOrderConfirmationBody(action, prefix),
      });
      return {
        buyerDiscovery: existing ? { ...existing, step: "confirm" as const, pendingActionId: action.id } : { step: "confirm" as const, recommendations: [], pendingActionId: action.id },
        state: "buyer_commerce_writes_paused",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, pendingOrderConfirmationMessage(action, prefix, responseComposition?.body), input.now),
        recommendations: existing?.recommendations,
        responseComposition,
      };
    }

    if (input.paymentFlowId && input.paymentProvider?.name === "paystack" && existing?.paymentMethod !== "bank_transfer") {
      const body = `Choose how to pay ${formatNaira(action.payload.total)} before continuing to payment. No order or payment was created.`;
      return {
        buyerDiscovery: { ...(existing ?? { recommendations: [] }), step: "payment" as const, pendingActionId: action.id },
        state: "buyer_payment_method_pending",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, whatsappFlowMessage(
          body,
          "Choose payment",
          input.paymentFlowId,
          paymentMethodFlowToken({ secret: required(input.flowTokenSecret, "WhatsApp Flow token secret"), session: input.session, user: input.user, action, now: input.now }),
          PAYMENT_METHOD_FLOW_START_SCREEN,
          "No payment is confirmed until Neo receives the signed provider webhook.",
        ), input.now),
        recommendations: existing?.recommendations,
      };
    }

    if (input.paymentProvider && !supportsInWhatsAppPayment(input.paymentProvider)) {
      const body = "In-WhatsApp payment is temporarily unavailable for the configured provider. I did not create an order or payment; Neo will not redirect you to a hosted checkout.";
      return {
        buyerDiscovery: existing ? { ...existing, step: "confirm" as const, pendingActionId: action.id } : { step: "confirm" as const, recommendations: [], pendingActionId: action.id },
        state: "buyer_payment_provider_unsupported",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(body), input.now),
        recommendations: existing?.recommendations,
      };
    }

    const payload = action.payload;
    const payloadItems = pendingOrderItems(payload);
    const cartChanged = async () => {
      await invalidatePendingAction(db, action.id, "The buyer-owned cart changed before confirmation.", input.now);
      return pendingActionRecoveryReply(db, input, existing, "This checkout was invalidated because the cart changed. Nothing was created; send the current catalogue cart again.");
    };
    const currentCart = payload.cartId ? await getBuyerCart(db, payload.cartId, input.user.id) : undefined;
    if (payload.cartId) {
      const currentCartItems = currentCart?.items
        .map((item) => ({ productVariantId: item.productVariantId, quantity: item.quantity }))
        .sort((left, right) => left.productVariantId.localeCompare(right.productVariantId));
      const expectedCartItems = payloadItems
        .map((item) => ({ productVariantId: item.productVariantId, quantity: item.quantity }))
        .sort((left, right) => left.productVariantId.localeCompare(right.productVariantId));
      if (!currentCart
        || currentCart.status !== "active"
        || currentCart.version !== payload.cartVersion
        || JSON.stringify(currentCartItems) !== JSON.stringify(expectedCartItems)) return cartChanged();
    }
    const itemUnavailable = async (productTitle: string) => {
      await invalidatePendingAction(db, action.id, "Product or requested stock is no longer available.", input.now);
      return pendingActionRecoveryReply(db, input, existing, `This checkout changed because ${productTitle} or its requested quantity is no longer available. Nothing was created; please search again.`);
    };
    const currentItems = [];
    for (const item of payloadItems) {
      const current = await publishedCatalogueVariant(db, item.productVariantId);
      if (!current || current.availableForSale < item.quantity) return itemUnavailable(item.productTitle);
      currentItems.push({ payload: item, current });
    }
    let current = currentItems[0]?.current;
    if (!current) {
      await invalidatePendingAction(db, action.id, "Product or requested stock is no longer available.", input.now);
      return pendingActionRecoveryReply(db, input, existing, "This checkout changed because the product or requested quantity is no longer available. Nothing was created; please search again.");
    }
    const merchant = await getMerchant(db, payload.merchantId);
    const shopStopped = async () => {
      await invalidatePendingAction(db, action.id, "The shop stopped selling before confirmation.", input.now);
      return pendingActionRecoveryReply(db, input, existing, "This checkout was stopped because the shop is not selling on Neo right now. Nothing was created. Please choose a product from another shop.");
    };
    // Also asked before the courier: when the courier fails, the buyer still gets this answer.
    if (await reviewedShop(db, payload, action.createdAt) === "stopped") return shopStopped();
    if (!input.logisticsProvider || !merchant.pickupAddressId) {
      await invalidatePendingAction(db, action.id, "Current delivery quote cannot be revalidated.", input.now);
      return pendingActionRecoveryReply(db, input, existing, "This checkout was invalidated because a current courier quote is unavailable. Nothing was created.");
    }

    const currentQuote = await quotePendingOrderDelivery(db, {
      provider: input.logisticsProvider,
      actionReference: input.event.providerMessageId,
      pickupAddressId: merchant.pickupAddressId,
      delivery: payload.stagedAddress,
      productVariantId: current.variant.id,
      quantity: payload.quantity,
      items: currentItems.map((item) => ({ productVariantId: item.current.variant.id, quantity: item.payload.quantity })),
      subtotal: currentItems.reduce((sum, item) => sum + item.current.variant.price * item.payload.quantity, 0),
      currency: current.product.currency,
      now: input.now,
    });
    // Price and stock stay locked from here and nothing is written yet. The items are read again behind the lock, so a buyer who
    // lost the last item or whose price just changed gets a reply, not a failed message. In a transaction the cart lock is held
    // until the commit too; it comes first, as in createOrderFromCart.
    const lockStock = () => lockVariantStock(db, payloadItems.map((item) => item.productVariantId), false);
    await (currentCart ? db.withAdvisoryLock(cartLockKey(currentCart), lockStock) : lockStock());
    for (const item of currentItems) {
      const latest = await publishedCatalogueVariant(db, item.payload.productVariantId);
      if (!latest || latest.availableForSale < item.payload.quantity) return itemUnavailable(item.payload.productTitle);
      item.current = latest;
    }
    current = currentItems[0]!.current;
    const lockedCart = currentCart && await getBuyerCart(db, currentCart.id, input.user.id);
    if (currentCart && (lockedCart?.status !== "active" || lockedCart.version !== currentCart.version)) return cartChanged();
    // The cart takes the current prices: the buyer has reviewed them already, or reviews them next. An order is refused for an old one.
    const cart = lockedCart && await replaceActiveBuyerCart(db, lockedCart);

    const commercialStateChanged = currentItems.some((item) =>
      reviewedItemChanges(item.payload, payload, item.current, action.createdAt).length > 0)
      || merchant.pickupAddressId !== payload.deliveryQuote.pickupAddressId
      || !sameDeliveryQuoteTerms(payload.deliveryQuote, currentQuote);

    // Asked after the courier answered, which can take a while. Nothing but reads happens between this and the order.
    const shop = await reviewedShop(db, payload, action.createdAt);
    if (shop === "stopped") return shopStopped();
    if (commercialStateChanged || shop === "edited") {
      await invalidatePendingAction(db, action.id, "Price, product details, stock, pickup, or delivery quote changed before confirmation.", input.now);
      const replacementItems = [];
      for (const item of currentItems) {
        // The last read: the new review, its changes and its total all come from this one.
        const latest = await publishedCatalogueVariant(db, item.current.variant.id);
        const selected = latest && rankBuyerRecommendations([latest])[0];
        if (!selected || latest.availableForSale < item.payload.quantity) return pendingActionRecoveryReply(db, input, existing, "This checkout changed and a product is no longer available. Nothing was created.");
        replacementItems.push({ selected, quantity: item.payload.quantity, current: latest, before: item.payload });
      }
      const selected = replacementItems[0]!.selected;
      const replacement = await stagePendingPlaceOrderAction(db, {
        session: input.session,
        user: input.user,
        selected,
        quantity: payload.quantity,
        items: replacementItems,
        cartId: cart?.id,
        cartVersion: cart?.version,
        stagedAddress: payload.stagedAddress,
        logisticsProvider: input.logisticsProvider,
        pickupAddressId: merchant.pickupAddressId,
        actionReference: input.event.providerMessageId,
        now: input.now,
        deliveryQuote: currentQuote,
        changes: checkoutReviewChanges({
          before: payload,
          items: replacementItems.map(({ before, current }) => ({ before, current, changes: reviewedItemChanges(before, payload, current, action.createdAt) })),
          shopEdited: shop === "edited" || await reviewedShop(db, payload, action.createdAt) === "edited",
          quote: currentQuote,
          total: calculateOrderTotals({ items: replacementItems.map((item) => ({ price: item.current.variant.price, quantity: item.quantity })), deliveryFee: currentQuote.fee }).total,
          pictureUrl: (stored) => publicMediaUrl(stored, input.appUrl),
        }),
      });
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "checkout_reconfirmation",
        groundedFacts: [pendingCheckoutResponseFact(replacement, "checkout_terms_changed")],
        recovery: "review_confirmation",
        nextStep: "confirm_or_cancel",
        surface: "buttons",
        body: pendingOrderConfirmationBody(replacement),
      });
      return {
        buyerDiscovery: existing ? { ...existing, step: "confirm" as const, pendingActionId: replacement.id } : { step: "confirm" as const, recommendations: [selected], pendingActionId: replacement.id },
        state: "buyer_order_reconfirmation_required",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, pendingOrderConfirmationMessage(replacement, undefined, responseComposition?.body), input.now),
        recommendations: existing?.recommendations ?? [selected],
        selectedRecommendation: selected,
        responseComposition,
      };
    }

    const selected = rankBuyerRecommendations([current])[0];
    if (!selected) throw new Error("Confirmed order product could not be rendered.");
    action = await beginPendingActionExecution<PendingPlaceOrderPayload>(db, {
      actionId: action.id,
      actionType: "place_order",
      chatSessionId: input.session.id,
      actorUserId: input.user.id,
      payloadDigest: confirmation.payloadDigest,
      confirmationEventId: input.event.providerMessageId,
      now: input.now,
    });
    const authorization = {
      kind: "pending_action" as const,
      actorUserId: input.user.id,
      idempotencyKey: action.id,
      pendingAction: action,
    };
    const created = await executeRegisteredConversationAction({
      tool: "create_order",
      authorization,
      execute: async () => {
        const address = await createAddress(db, { userId: input.user.id, label: "WhatsApp delivery", ...action.payload.stagedAddress });
        const order = cart
          ? await createOrderFromCart(db, {
              buyerId: input.user.id,
              cartId: cart.id,
              expectedCartVersion: cart.version,
              deliveryAddressId: address.id,
              deliveryFee: action.payload.deliveryFee,
              serviceFee: action.payload.serviceFee,
              discount: action.payload.discount,
              actor: { actorType: "user", actorId: input.user.id },
            })
          : await createOrderFromVariant(db, {
              buyerId: input.user.id,
              merchantId: action.payload.merchantId,
              storeId: action.payload.storeId,
              productVariantId: action.payload.productVariantId,
              quantity: action.payload.quantity,
              deliveryAddressId: address.id,
              deliveryFee: action.payload.deliveryFee,
              serviceFee: action.payload.serviceFee,
              discount: action.payload.discount,
              actor: { actorType: "user", actorId: input.user.id },
            });
        return { address, order };
      },
      summarize: ({ address, order }) => ({
        authorization: {
          kind: "pending_action",
          chatSessionId: input.session.id,
          actorUserId: input.user.id,
          subjectBuyerId: order.buyerId,
          actionId: action.id,
          confirmationEventId: input.event.providerMessageId,
        },
        ...(cart ? { cartId: cart.id, cartVersion: cart.version } : {}),
        addressId: address.id,
        orderId: order.id,
        orderNumber: order.orderNumber,
        orderStatus: order.status,
        itemCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
        total: order.total,
        currency: order.currency,
      }),
    });
    const { address, order } = created.value;
    const queuedPayment = Boolean(input.paymentProvider);
    const initiated = await executeRegisteredConversationAction({
      tool: "initiate_payment",
      authorization,
      execute: async () => input.paymentProvider
          ? await queuePaymentInitialization(db, {
            orderId: order.id,
            method: existing?.paymentMethod ?? "bank_transfer",
            provider: input.paymentProvider,
            actor: { actorType: "user", actorId: input.user.id },
            traceId: `whatsapp:${input.event.eventId}`,
            notification: { chatSessionId: input.session.id, phoneNumber: input.user.phoneNumber, provider: input.provider.name },
          })
        : await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: input.user.id } }),
      summarize: (payment) => ({
        authorization: {
          kind: "pending_action",
          chatSessionId: input.session.id,
          actorUserId: input.user.id,
          subjectBuyerId: order.buyerId,
          actionId: action.id,
          confirmationEventId: input.event.providerMessageId,
        },
        paymentId: payment.id,
        orderId: payment.orderId,
        paymentStatus: payment.status,
        provider: payment.provider,
        providerDelivery: input.paymentProvider ? "outbox" as const : "mock" as const,
      }),
    });
    const payment = initiated.value;
    await completePendingAction(db, action.id, { addressId: address.id, orderId: order.id, paymentId: payment.id }, input.now);
    const paymentExpiresAt = paymentExpiry(input.now);
    const toolExecutions: ConversationToolExecution[] = [
      { tool: "get_product_details", status: "executed", result: catalogueToolFact(current) },
      { tool: "check_inventory", status: "executed", result: { inventory: currentItems.map((item) => ({ productId: item.current.product.id, variantId: item.current.variant.id, availableForSale: item.current.availableForSale })) } },
      {
        tool: "get_delivery_options",
        status: "executed",
        result: {
          provider: currentQuote.provider,
          service: currentQuote.service,
          fee: currentQuote.fee,
          currency: currentQuote.currency,
          promisedDeliveryWindow: currentQuote.promisedDeliveryWindow,
          expiresAt: currentQuote.expiresAt,
        },
      },
      created.execution,
      initiated.execution,
    ];
    const paymentContent = queuedPayment ? paymentInitializationQueuedMessage(order) : paymentInstructionMessage(selected, order, payment, paymentExpiresAt);
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "checkout_payment_pending",
      groundedFacts: [
        { source: "tool", sourceId: "create_order", kind: "confirmed_order", value: created.execution.result },
        { source: "tool", sourceId: "initiate_payment", kind: "payment_initialization", value: initiated.execution.result },
      ],
      recovery: "complete_payment",
      nextStep: "pay_or_wait_for_link",
      surface: responseSurfaceForContent(paymentContent),
      body: responseBodyForContent(paymentContent),
    });
    const buyerOutboundMessage = await insertOutboundWhatsAppMessage(db, input.session, input.provider, paymentContent, input.now);
    return {
      buyerDiscovery: {
        ...(existing ?? { recommendations: [selected] }),
        step: "ordered" as const,
        selectedProductId: selected.productId,
        selectedVariantId: selected.variantId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        paymentId: payment.id,
        paymentReference: payment.providerReference,
        paymentExpiresAt,
        pendingActionId: undefined,
        pendingCatalogOrder: undefined,
        checkoutDraftActionId: undefined,
      },
      state: "buyer_order_payment_pending",
      outboundMessage: buyerOutboundMessage,
      recommendations: existing?.recommendations ?? [selected],
      selectedRecommendation: selected,
      order,
      payment,
      toolExecutions,
      responseComposition,
    };
  } catch (error) {
    if (!(error instanceof PendingActionError)) throw error;
    return pendingActionRecoveryReply(db, input, existing, error.message, confirmation.actionId);
  }
}

/** A second tap on a card that was already carried out. The chat stays where it was, such as waiting for the payment. */
async function usedConfirmationReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; now: string },
  existing: BuyerDiscoveryMetadata | undefined,
) {
  return {
    buyerDiscovery: existing ?? { step: "results" as const, recommendations: [] },
    state: input.session.state,
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt("This confirmation has already been used or is no longer available."), input.now),
    recommendations: existing?.recommendations,
  };
}

async function pendingActionRecoveryReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; user: UserRecord; groundedResponseEnabled: boolean; now: string },
  existing: BuyerDiscoveryMetadata | undefined,
  message: string,
  tappedActionId?: string,
) {
  const open = await latestOpenPendingAction<PendingPlaceOrderPayload>(db, input.session.id, "place_order");
  if (!open && tappedActionId
    && await completedPendingAction(db, { actionId: tappedActionId, actionType: "place_order", chatSessionId: input.session.id, actorUserId: input.user.id })) {
    return usedConfirmationReply(db, input, existing);
  }
  const body = open ? pendingOrderConfirmationBody(open, message) : message;
  const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
    purpose: "checkout_recovery",
    groundedFacts: open
      ? [pendingCheckoutResponseFact(open, "checkout_recovery")]
      : [{ source: "session", sourceId: input.session.id, kind: "checkout_confirmation_invalid", value: { openActionAvailable: false } }],
    recovery: open ? "review_confirmation" : "resume_checkout",
    nextStep: open ? "confirm_or_cancel" : "retry_checkout",
    surface: open ? "buttons" : "text",
    body,
  });
  return {
    buyerDiscovery: open
      ? existing ? { ...existing, step: "confirm" as const, pendingActionId: open.id } : { step: "confirm" as const, recommendations: [], pendingActionId: open.id }
      : existing ? { ...existing, step: "selected" as const, pendingActionId: undefined } : { step: "results" as const, recommendations: [] },
    state: open ? "buyer_order_confirmation_pending" : "buyer_order_confirmation_invalid",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, open ? pendingOrderConfirmationMessage(open, message, responseComposition?.body) : textInputPrompt(responseComposition?.body ?? message), input.now),
    recommendations: existing?.recommendations,
    responseComposition,
  };
}

function pendingOrderConfirmationBody(action: PendingActionRecord<PendingPlaceOrderPayload>, prefix?: string): string {
  const body = prefix ? `${prefix}\n\n${action.displayedSummary}` : action.displayedSummary;
  return body.length <= WHATSAPP_PRESENTATION_LIMITS.body ? body : checkoutReviewBody(action.payload, prefix);
}

function pendingOrderConfirmationMessage(action: PendingActionRecord<PendingPlaceOrderPayload>, prefix?: string, composedBody?: string): WhatsAppOutboundMessageContent {
  const body = composedBody ?? pendingOrderConfirmationBody(action, prefix);
  return interactiveButtons(body, [
    { id: pendingActionConfirmationId(action), title: "Pay Now" },
    { id: `edit_checkout:${action.id}`, title: "Edit Checkout" },
    { id: pendingActionCancellationId(action), title: "Cancel" },
  ]);
}

function sameDeliveryQuoteTerms(left: PendingPlaceOrderPayload["deliveryQuote"], right: PendingPlaceOrderPayload["deliveryQuote"]): boolean {
  return left.provider === right.provider
    && left.service === right.service
    && left.fee === right.fee
    && left.currency === right.currency
    && left.promisedDeliveryWindow === right.promisedDeliveryWindow
    && left.pickupAddressId === right.pickupAddressId;
}

function isGenericOrWrongActionConfirmation(body: string | undefined): boolean {
  const value = body?.trim() ?? "";
  return /^(?:yes|confirm|confirmed|proceed|go ahead|place (?:the )?order|buy it|order it|confirm_[a-z0-9:_-]+)[.!]?$/i.test(value)
    || /^pay(?:\s+now)?(?:\s+(?:now|please|pls|abeg|na))*[.!]?$/i.test(value);
}

function safeDeliveryQuoteError(error: unknown): string {
  const message = error instanceof Error ? error.message : "the delivery provider did not return a usable quote";
  if (/weight/i.test(message)) return "the seller must add the product weight before this courier can quote";
  if (/unavailable|no available|not configured|no live courier/i.test(message)) return "no live courier option is currently available";
  return "the delivery provider did not return a usable quote";
}

async function advanceBuyerReturnIntake(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    metadata: ChatMetadata;
    user: UserRecord;
    body?: string;
    provider: WhatsAppProvider;
    event: WhatsAppInboundWebhookEvent;
    uploadStorage?: UploadStorage;
    plannedOrderStatus?: ConversationOrderStatusContext;
    now: string;
  },
): Promise<{
  state: string;
  outboundMessage: MessageEventRecord;
  order?: OrderRecord;
  payment?: PaymentRecord;
  buyerReturn?: BuyerReturnMetadata | null;
  toolExecutions?: ConversationToolExecution[];
}> {
  const intake = input.metadata.buyerReturn;
  if (!intake || intake.step === "submitted") throw new Error("Buyer return intake is not active.");

  if (isCancelReturnRequest(input.body)) {
    return {
      state: "buyer_return_cancelled",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, interactiveButtons(
        `Return intake for ${intake.orderNumber} was cancelled. No case was opened and no file was stored.`,
        [{ id: `Track order ${intake.orderNumber}`, title: "View order" }],
      ), input.now),
      buyerReturn: null,
    };
  }

  const context = input.plannedOrderStatus;
  if (!context || context.order.id !== intake.orderId || context.order.orderNumber !== intake.orderNumber) {
    return {
      state: "buyer_return_access_denied",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(
        "I could not verify this return against an order owned by this WhatsApp number. No case was opened and no file was stored.",
      ), input.now),
      buyerReturn: null,
    };
  }

  if (intake.step === "claim") {
    const claim = optional(input.body);
    if (!claim || input.event.media) {
      return {
        state: "buyer_return_claim_pending",
        outboundMessage: await insertOrderContextMessage(db, input, context.order, buyerReturnClaimPromptMessageFromMetadata(intake)),
        order: context.order,
        payment: context.payment,
        buyerReturn: intake,
      };
    }
    const next: BuyerReturnMetadata = { ...intake, step: "evidence", buyerClaim: shortText(claim, 1_000) };
    return {
      state: "buyer_return_evidence_pending",
      outboundMessage: await insertOrderContextMessage(db, input, context.order, buyerReturnEvidencePromptMessage(next)),
      order: context.order,
      payment: context.payment,
      buyerReturn: next,
    };
  }

  const existing = await latestReturnCaseForOrder(db, intake.orderId);
  if (existing) {
    const submitted = { ...intake, step: "submitted" as const, returnCaseId: existing.id };
    return {
      state: "buyer_return_submitted",
      outboundMessage: await insertOrderContextMessage(db, input, context.order, buyerReturnCaseConfirmationMessage(submitted)),
      order: context.order,
      payment: context.payment,
      buyerReturn: submitted,
    };
  }

  const media = input.event.media;
  if (!media || (input.event.messageType !== "image" && input.event.messageType !== "document")) {
    return {
      state: "buyer_return_evidence_pending",
      outboundMessage: await insertOrderContextMessage(db, input, context.order, buyerReturnEvidencePromptMessage(intake)),
      order: context.order,
      payment: context.payment,
      buyerReturn: intake,
    };
  }
  if (!input.uploadStorage || !input.provider.downloadMedia) {
    return {
      state: "buyer_return_evidence_unavailable",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(
        "I could not securely retrieve that evidence file. No case was opened and nothing was stored. Please retry when private media storage is available.",
      ), input.now),
      order: context.order,
      payment: context.payment,
      buyerReturn: intake,
    };
  }

  const file = await input.provider.downloadMedia(media);
  const upload = await createPrivateUpload(db, input.uploadStorage, {
    file: { contentType: file.contentType, data: file.data, fileName: file.fileName },
    orderId: intake.orderId,
    ownerUserId: input.user.id,
    purpose: "dispute_evidence",
  });
  try {
    const opened = await executeRegisteredConversationAction({
      tool: "open_return_case",
      authorization: { kind: "verified_buyer", actorUserId: input.user.id, idempotencyKey: `return-case:${intake.orderId}` },
      execute: async () => await openReturnCase(db, {
        orderId: intake.orderId,
        buyerPhoneNumber: input.session.phoneNumber,
        type: intake.type,
        buyerClaim: required(intake.buyerClaim, "Return issue details"),
        evidenceUrls: [privateUploadPath(upload)],
      }),
      summarize: (returnCase): BuyerReturnCaseActionToolFact => ({
        authorization: {
          kind: "verified_buyer",
          chatSessionId: input.session.id,
          actorUserId: input.user.id,
          subjectBuyerId: returnCase.buyerId,
          idempotencyKey: `return-case:${intake.orderId}`,
        },
        returnCaseId: returnCase.id,
        orderId: returnCase.orderId,
        type: returnCase.type,
        status: returnCase.status,
        evidenceCount: returnCase.evidenceUrls.length,
        alreadyApplied: false,
      }),
    });
    const returnCase = opened.value;
    const submitted = { ...intake, step: "submitted" as const, returnCaseId: returnCase.id };
    return {
      state: "buyer_return_submitted",
      outboundMessage: await insertOrderContextMessage(db, input, context.order, buyerReturnCaseConfirmationMessage(submitted)),
      order: context.order,
      payment: context.payment,
      buyerReturn: submitted,
      toolExecutions: [opened.execution],
    };
  } catch (error) {
    await removePrivateUpload(db, input.uploadStorage, upload.id).catch(() => undefined);
    if (error instanceof Error && /return-eligible|after payment|phone number|evidence|issue details/i.test(error.message)) {
      return {
        state: "buyer_return_not_eligible",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(`${error.message} No case was opened and no evidence file was retained.`), input.now),
        order: context.order,
        payment: context.payment,
        buyerReturn: null,
      };
    }
    throw error;
  }
}

async function advanceOrderTracking(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    metadata: ChatMetadata;
    user: UserRecord;
    body?: string;
    provider: WhatsAppProvider;
    providerMessageId: string;
    appUrl?: string;
    event: WhatsAppInboundWebhookEvent;
    uploadStorage?: UploadStorage;
    plannedOrderStatus?: ConversationOrderStatusContext;
    plannedBuyerOrders?: BuyerOrderSummary[];
    orderLookupBlocker?: string;
    groundedResponseEnabled: boolean;
    orderRemedyChannelAdapter: OrderRemedyChannelAdapter;
    now: string;
  },
): Promise<{
  state: string;
  outboundMessage: MessageEventRecord;
  order?: OrderRecord;
  payment?: PaymentRecord;
  buyerReturn?: BuyerReturnMetadata | null;
  toolExecutions?: ConversationToolExecution[];
  responseComposition?: GroundedBuyerDiscoveryResponse;
}> {
  if (input.metadata.buyerReturn && input.metadata.buyerReturn.step !== "submitted") {
    return await advanceBuyerReturnIntake(db, input);
  }
  const remedyConfirmation = parsePendingOrderRemedyConfirmation(input.body);
  if (remedyConfirmation) return await advancePendingOrderRemedyConfirmation(db, input, remedyConfirmation);

  const remedyRequest = buyerOrderRemedyRequest(input.body);
  if (remedyRequest) {
    const orderNumber = orderNumberFromTrackingRequest(input.body);
    if (!orderNumber) {
      const body = "Send the Neo order reference from the buyer WhatsApp number before I stage this request.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "order_remedy_reference_required",
        groundedFacts: [{ source: "runtime", sourceId: "order_reference", kind: "order_reference_required", value: { orderChanged: false, providerCalled: false } }],
        recovery: "provide_order_reference",
        nextStep: "provide_order_reference",
        surface: "text",
        body,
      });
      const channelOutcome = input.orderRemedyChannelAdapter.referenceRequired(responseComposition?.body);
      return {
        state: channelOutcome.state,
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, orderRemedyChannelOutcomeMessage(channelOutcome), input.now),
        responseComposition,
      };
    }
    if (!input.plannedOrderStatus || input.plannedOrderStatus.order.orderNumber !== orderNumber) {
      const body = "I could not authorize that order for this WhatsApp buyer. Check the reference and try again; I changed nothing.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "order_remedy_access_denied",
        groundedFacts: [{ source: "runtime", sourceId: "order_access", kind: "order_access_denied", value: { orderFactsDisclosed: false, orderChanged: false, providerCalled: false } }],
        recovery: "retry_owned_order_reference",
        nextStep: "provide_order_reference",
        surface: "text",
        body,
      });
      const channelOutcome = input.orderRemedyChannelAdapter.accessDenied(responseComposition?.body);
      return {
        state: channelOutcome.state,
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, orderRemedyChannelOutcomeMessage(channelOutcome), input.now),
        responseComposition,
      };
    }

    const { order, payment } = input.plannedOrderStatus;
    const eligibility = remedyRequest === "cancel_order"
      ? await buyerOrderCancellationEligibility(db, order.id, input.user.id)
      : await buyerOrderRefundEligibility(db, order.id, input.user.id);
    if (!eligibility.eligible) {
      const body = remedyRequest === "request_refund" && ["refund_requested", "refunded"].includes(order.status)
        ? orderRemedyRefundStatus(order, payment, order.status === "refunded" ? "complete" : "in progress")
        : remedyRequest === "cancel_order"
          ? "This order can’t be cancelled at its current stage. I have not changed the order or payment."
          : `${eligibility.reason} I have not changed the order or payment.`;
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "order_remedy_ineligible",
        groundedFacts: [{ source: "tool", sourceId: "get_order_status", kind: "current_order_status", value: input.plannedOrderStatus.fact }],
        recovery: "none",
        nextStep: "open_secure_tracking",
        surface: "text",
        body,
      });
      const channelOutcome = input.orderRemedyChannelAdapter.notEligible({
        action: remedyRequest,
        order,
        payment,
        reason: eligibility.reason,
        composedBody: responseComposition?.body,
      });
      return {
        state: channelOutcome.state,
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, orderRemedyChannelOutcomeMessage(channelOutcome), input.now),
        order,
        payment,
        responseComposition,
      };
    }

    const expiresAt = new Date(Date.parse(input.now) + 15 * 60_000).toISOString();
    const reason = input.body?.trim() || (remedyRequest === "cancel_order" ? "Buyer requested cancellation via WhatsApp." : "Buyer requested a refund via WhatsApp.");
    const action = remedyRequest === "cancel_order"
      ? await createPendingCancelOrderAction(db, {
          chatSessionId: input.session.id,
          actorUserId: input.user.id,
          payload: {
            buyerId: input.user.id,
            orderId: order.id,
            orderNumber: order.orderNumber,
            expectedOrderStatus: order.status,
            expectedPaymentId: payment?.id,
            expectedPaymentStatus: payment?.status,
            reason,
            expiresAt,
          },
          displayedSummary: orderRemedyCancellationSummary(order, expiresAt),
          now: input.now,
        })
      : await createPendingRefundRequestAction(db, {
          chatSessionId: input.session.id,
          actorUserId: input.user.id,
          payload: {
            buyerId: input.user.id,
            orderId: order.id,
            orderNumber: order.orderNumber,
            expectedOrderStatus: order.status,
            expectedPaymentId: eligibility.payment!.id,
            expectedPaymentStatus: eligibility.payment!.status === "partially_refunded" ? "partially_refunded" : "confirmed",
            reason,
            expiresAt,
          },
          displayedSummary: orderRemedyRefundSummary(order, payment, expiresAt),
          now: input.now,
        });
    const body = action.displayedSummary;
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: remedyRequest === "cancel_order" ? "order_cancellation_confirmation" : "refund_request_confirmation",
      groundedFacts: [
        { source: "tool", sourceId: "get_order_status", kind: "current_order_status", value: input.plannedOrderStatus.fact },
        {
          source: "session",
          sourceId: action.id,
          kind: "pending_order_remedy",
          value: {
            actionId: action.id,
            actionType: action.actionType,
            payloadDigest: action.payloadDigest,
            subjectBuyerId: action.payload.buyerId,
            orderId: action.payload.orderId,
            orderNumber: action.payload.orderNumber,
            expectedOrderStatus: action.payload.expectedOrderStatus,
            expectedPaymentId: action.payload.expectedPaymentId,
            expectedPaymentStatus: action.payload.expectedPaymentStatus,
            expiresAt: action.expiresAt,
          },
        },
      ],
      recovery: "review_confirmation",
      nextStep: "confirm_or_cancel",
      surface: "buttons",
      body,
    });
    const channelOutcome = input.orderRemedyChannelAdapter.review(action, undefined, responseComposition?.body);
    return {
      state: channelOutcome.state,
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, orderRemedyChannelOutcomeMessage(channelOutcome), input.now),
      order,
      payment,
      responseComposition,
    };
  }

  if (isGenericOrWrongActionConfirmation(input.body)) {
    const openCancellation = await latestOpenPendingAction<PendingCancelOrderPayload>(db, input.session.id, "cancel_order");
    const openRefund = openCancellation ? undefined : await latestOpenPendingAction<PendingRefundRequestPayload>(db, input.session.id, "request_refund");
    const openRemedy = openCancellation ?? openRefund;
    if (openRemedy) {
      const prefix = "Use the action-specific confirmation button below. A free-form reply cannot cancel an order or request a refund.";
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: openRemedy.actionType === "cancel_order" ? "order_cancellation_confirmation" : "refund_request_confirmation",
        groundedFacts: [{ source: "session", sourceId: openRemedy.id, kind: "pending_order_remedy", value: { actionId: openRemedy.id, actionType: openRemedy.actionType, payloadDigest: openRemedy.payloadDigest, subjectBuyerId: openRemedy.payload.buyerId, orderId: openRemedy.payload.orderId, expiresAt: openRemedy.expiresAt } }],
        recovery: "review_confirmation",
        nextStep: "confirm_or_cancel",
        surface: "buttons",
        body: `${prefix}\n\n${openRemedy.displayedSummary}`,
      });
      const channelOutcome = input.orderRemedyChannelAdapter.review(openRemedy, prefix, responseComposition?.body);
      return {
        state: channelOutcome.state,
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, orderRemedyChannelOutcomeMessage(channelOutcome), input.now),
        responseComposition,
      };
    }
  }

  const reviewRating = ratingFromReview(input.body);
  const reviewedOrderNumber = input.metadata.orderTracking?.orderNumber;

  if (reviewRating && reviewedOrderNumber && input.plannedOrderStatus?.order.orderNumber === reviewedOrderNumber) {
    const reviewedOrder = input.plannedOrderStatus.order;
    const comment = reviewComment(input.body);
    try {
      const existingReview = await reviewForOrder(db, reviewedOrder.id);
      if (existingReview && (existingReview.rating !== reviewRating || existingReview.comment !== comment)) {
        const body = "This delivered order already has a verified review. I did not replace or create another review.";
        const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
          purpose: "order_review_ineligible",
          groundedFacts: [{ source: "tool", sourceId: "get_order_status", kind: "current_order_status", value: input.plannedOrderStatus.fact }],
          recovery: "none",
          nextStep: "none",
          surface: "text",
          body,
        });
        return {
          state: "order_review_not_eligible",
          outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
          order: reviewedOrder,
          payment: input.plannedOrderStatus.payment,
          responseComposition,
        };
      }
      const recorded = await executeRegisteredConversationAction({
        tool: "create_review",
        authorization: { kind: "verified_buyer", actorUserId: input.user.id, idempotencyKey: `order-review:${reviewedOrder.id}` },
        execute: async (): Promise<{ review: ReviewRecord; alreadyApplied: boolean }> => existingReview
          ? { review: existingReview, alreadyApplied: true }
          : { review: await createOrderReview(db, { buyerId: input.user.id, orderId: reviewedOrder.id, rating: reviewRating, comment }), alreadyApplied: false },
        summarize: ({ review, alreadyApplied }): BuyerOrderReviewActionToolFact => ({
          authorization: { kind: "verified_buyer", chatSessionId: input.session.id, actorUserId: input.user.id, subjectBuyerId: review.buyerId, idempotencyKey: `order-review:${reviewedOrder.id}` },
          reviewId: review.id,
          orderId: review.orderId,
          productId: review.productId,
          merchantId: review.merchantId,
          rating: review.rating,
          status: review.status,
          alreadyApplied,
        }),
      });
      const review = recorded.value.review;
      const body = recorded.value.alreadyApplied
        ? `Your existing ${review.rating}-star verified review is already recorded; I did not create another review.`
        : `Thanks. Your ${review.rating}-star verified review is now helping other buyers.`;
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "order_review_result",
        groundedFacts: [{ source: "tool", sourceId: "create_review", kind: "authorized_order_review", value: recorded.execution.result }],
        recovery: "none",
        nextStep: "none",
        surface: "text",
        body,
      });
      return {
        state: "order_review_recorded",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, reviewRecordedMessage(responseComposition?.body ?? body), input.now),
        order: reviewedOrder,
        payment: input.plannedOrderStatus.payment,
        toolExecutions: [recorded.execution],
        responseComposition,
      };
    } catch (error) {
      if (!(error instanceof Error) || !/Only the buyer|Only delivered orders|no item|already has a review|500 characters/i.test(error.message)) throw error;
      const body = `${error.message} I did not create or change a review, order, payment, payout, inventory record, or dispute.`;
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "order_review_ineligible",
        groundedFacts: [{ source: "tool", sourceId: "get_order_status", kind: "current_order_status", value: input.plannedOrderStatus.fact }],
        recovery: "none",
        nextStep: "open_secure_tracking",
        surface: "text",
        body,
      });
      return {
        state: "order_review_not_eligible",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
        order: reviewedOrder,
        payment: input.plannedOrderStatus.payment,
        responseComposition,
      };
    }
  }

  if (reviewRating && reviewedOrderNumber) {
    const body = "I could not authorize that delivered order for this WhatsApp buyer. I did not create or change a review.";
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "order_review_access_denied",
      groundedFacts: [{ source: "runtime", sourceId: "review_order_access", kind: "order_access_denied", value: { orderFactsDisclosed: false, reviewCreated: false } }],
      recovery: "retry_owned_order_reference",
      nextStep: "provide_order_reference",
      surface: "text",
      body,
    });
    return {
      state: "order_review_not_eligible",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
      responseComposition,
    };
  }

  const orderNumber = orderNumberFromTrackingRequest(input.body)
    ?? input.plannedOrderStatus?.order.orderNumber
    ?? input.metadata.orderTracking?.orderNumber
    ?? input.metadata.buyerDiscovery?.orderNumber;

  if (!orderNumber) {
    const orders = input.plannedBuyerOrders ?? [];
    if (input.orderLookupBlocker === "order_item_ambiguous" || input.orderLookupBlocker === "order_item_not_found" || input.orderLookupBlocker === "buyer_has_no_orders") {
      const body = input.orderLookupBlocker === "order_item_ambiguous"
        ? "I found more than one purchase matching that item. Choose the one you want to track."
        : input.orderLookupBlocker === "order_item_not_found"
          ? "I couldn’t match that item to your purchases. Choose the item you want to track."
          : "I couldn’t find any orders purchased with this WhatsApp number.";
      const responseComposition = input.groundedResponseEnabled
        ? composeGroundedOrderTrackingResponse({ purpose: "order_tracking_selection_required", blocker: input.orderLookupBlocker, body })
        : undefined;
      return {
        state: orders.length ? "order_tracking_choose_purchase" : "order_tracking_empty",
        outboundMessage: await insertOutboundWhatsAppMessage(
          db,
          input.session,
          input.provider,
          orders.length ? buyerPurchaseHistoryMessage(orders, responseComposition?.body ?? body) : textInputPrompt(responseComposition?.body ?? body),
          input.now,
        ),
        responseComposition,
      };
    }
    const body = "Tell me the item you bought, or ask to see your purchases.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedOrderTrackingResponse({ purpose: "order_tracking_reference_required", blocker: "order_reference_required", body })
      : undefined;
    return {
      state: "order_tracking_needs_reference",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, trackingReferencePromptMessage(responseComposition?.body), input.now),
      responseComposition,
    };
  }

  if (!input.plannedOrderStatus || input.plannedOrderStatus.order.orderNumber !== orderNumber) {
    const blocker = "order_not_found_or_not_owned";
    const body = "I could not open that order from this WhatsApp number. Check the reference and try again from the buyer WhatsApp number.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedOrderTrackingResponse({ purpose: "order_tracking_access_denied", blocker, body })
      : undefined;
    return {
      state: "order_tracking_needs_reference",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, trackingAccessRecoveryMessage(responseComposition?.body), input.now),
      responseComposition,
    };
  }

  const { order, payment } = input.plannedOrderStatus;
  const body = orderTrackingBody(input.plannedOrderStatus.fact);
  const responseComposition = input.groundedResponseEnabled
    ? composeGroundedOrderTrackingResponse({
        purpose: "order_tracking_result",
        fact: input.plannedOrderStatus.fact,
        body,
        surface: "buttons",
      })
    : undefined;

  return {
    state: "order_tracking_shared",
    outboundMessage: await insertOrderContextMessage(
      db,
      input,
      order,
      orderTrackingMessage(input.plannedOrderStatus.fact, responseComposition?.body),
    ),
    order,
    payment,
    responseComposition,
  };
}

async function advancePendingOrderRemedyConfirmation(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    user: UserRecord;
    provider: WhatsAppProvider;
    providerMessageId: string;
    groundedResponseEnabled: boolean;
    orderRemedyChannelAdapter: OrderRemedyChannelAdapter;
    now: string;
  },
  confirmation: { actionId: string; actionType: "cancel_order" | "request_refund"; payloadDigest: string },
): Promise<{ state: string; outboundMessage: MessageEventRecord; order?: OrderRecord; payment?: PaymentRecord; toolExecutions?: ConversationToolExecution[]; responseComposition?: GroundedBuyerDiscoveryResponse }> {
  let claimed: PendingActionRecord<PendingCancelOrderPayload | PendingRefundRequestPayload> | undefined;
  try {
    await validatePendingActionConfirmation(db, {
      actionId: confirmation.actionId,
      actionType: confirmation.actionType,
      chatSessionId: input.session.id,
      actorUserId: input.user.id,
      payloadDigest: confirmation.payloadDigest,
      now: input.now,
    });
    claimed = await beginPendingActionExecution(db, {
      actionId: confirmation.actionId,
      actionType: confirmation.actionType,
      chatSessionId: input.session.id,
      actorUserId: input.user.id,
      payloadDigest: confirmation.payloadDigest,
      confirmationEventId: input.providerMessageId,
      now: input.now,
    }) as PendingActionRecord<PendingCancelOrderPayload | PendingRefundRequestPayload>;
    const authorization = {
      kind: "pending_action" as const,
      actorUserId: input.user.id,
      idempotencyKey: claimed.id,
      pendingAction: claimed,
    };
    const payload = claimed.payload;

    if (confirmation.actionType === "cancel_order") {
      const cancelled = await executeRegisteredConversationAction({
        tool: "cancel_order",
        authorization,
        execute: async () => await cancelUnpaidOrderByBuyer(db, {
          orderId: payload.orderId,
          buyerId: payload.buyerId,
          expectedOrderStatus: payload.expectedOrderStatus,
          expectedPaymentId: payload.expectedPaymentId,
          expectedPaymentStatus: payload.expectedPaymentStatus,
          reason: payload.reason,
        }),
        summarize: (result): BuyerOrderRemedyActionToolFact => ({
          authorization: {
            kind: "pending_action",
            chatSessionId: input.session.id,
            actorUserId: input.user.id,
            subjectBuyerId: result.order.buyerId,
            actionId: claimed!.id,
            confirmationEventId: input.providerMessageId,
          },
          action: "cancel_order",
          orderId: result.order.id,
          orderNumber: result.order.orderNumber,
          orderStatus: result.order.status,
          ...(result.payment ? { payment: result.payment } : {}),
          alreadyApplied: result.alreadyApplied,
          inventoryCompensated: result.inventoryCompensated,
        }),
      });
      await completePendingAction(db, claimed.id, { orderId: cancelled.value.order.id }, input.now);
      const payment = await paymentForOrder(db, cancelled.value.order.id);
      const body = `Order ${cancelled.value.order.orderNumber} is cancelled. Reserved stock has been released. No refund was initiated because no captured payment was cancelled.`;
      const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
        purpose: "order_cancellation_result",
        groundedFacts: [{ source: "tool", sourceId: "cancel_order", kind: "authorized_order_cancellation", value: cancelled.execution.result }],
        recovery: "none",
        nextStep: "none",
        surface: "text",
        body,
      });
      const channelOutcome = input.orderRemedyChannelAdapter.cancellationCompleted(
        cancelled.value.order.orderNumber,
        responseComposition?.body,
      );
      return {
        state: channelOutcome.state,
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, orderRemedyChannelOutcomeMessage(channelOutcome), input.now),
        order: cancelled.value.order,
        payment,
        toolExecutions: [cancelled.execution],
        responseComposition,
      };
    }

    const refundPayload = payload as PendingRefundRequestPayload;
    const requested = await executeRegisteredConversationAction({
      tool: "request_refund",
      authorization,
      execute: async () => await requestOrderRefundByBuyer(db, {
        orderId: refundPayload.orderId,
        buyerId: refundPayload.buyerId,
        expectedOrderStatus: refundPayload.expectedOrderStatus,
        expectedPaymentId: refundPayload.expectedPaymentId,
        expectedPaymentStatus: refundPayload.expectedPaymentStatus,
        reason: refundPayload.reason,
      }),
      summarize: (result): BuyerOrderRemedyActionToolFact => ({
        authorization: {
          kind: "pending_action",
          chatSessionId: input.session.id,
          actorUserId: input.user.id,
          subjectBuyerId: result.order.buyerId,
          actionId: claimed!.id,
          confirmationEventId: input.providerMessageId,
        },
        action: "request_refund",
        orderId: result.order.id,
        orderNumber: result.order.orderNumber,
        orderStatus: result.order.status,
        payment: result.payment,
        alreadyApplied: result.alreadyApplied,
        providerRefund: result.providerRefund,
      }),
    });
    await completePendingAction(db, claimed.id, { orderId: requested.value.order.id, paymentId: requested.value.payment.id }, input.now);
    const payment = await paymentForOrder(db, requested.value.order.id);
    const body = orderRemedyRefundStatus(requested.value.order, payment, "open");
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "refund_request_result",
      groundedFacts: [{ source: "tool", sourceId: "request_refund", kind: "authorized_refund_request", value: requested.execution.result }],
      recovery: "none",
      nextStep: "open_secure_tracking",
      surface: "text",
      body,
    });
    const channelOutcome = input.orderRemedyChannelAdapter.refundRequested(
      requested.value.order,
      payment,
      responseComposition?.body,
    );
    return {
      state: channelOutcome.state,
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, orderRemedyChannelOutcomeMessage(channelOutcome), input.now),
      order: requested.value.order,
      payment,
      toolExecutions: [requested.execution],
      responseComposition,
    };
  } catch (error) {
    if (!(error instanceof PendingActionError) && !(error instanceof BuyerOrderRemedyError)) throw error;
    if (claimed) await invalidatePendingAction(db, claimed.id, error.message, input.now);
    const body = `${error.message} I have not made a refund or any further order change.`;
    const responseComposition = maybeGroundedWorkflowResponse(input.groundedResponseEnabled, {
      purpose: "order_remedy_invalid",
      groundedFacts: [{ source: "session", sourceId: confirmation.actionId, kind: "order_remedy_confirmation_rejected", value: { actionId: confirmation.actionId, actionType: confirmation.actionType, orderChanged: false, providerCalled: false } }],
      recovery: "retry_owned_order_reference",
      nextStep: "provide_order_reference",
      surface: "text",
      body,
    });
    const channelOutcome = input.orderRemedyChannelAdapter.confirmationInvalid(
      responseComposition?.body ?? body,
      Boolean(claimed),
    );
    return {
      state: channelOutcome.state,
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, orderRemedyChannelOutcomeMessage(channelOutcome), input.now),
      responseComposition,
    };
  }
}

async function advanceProductCreation(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    metadata: ChatMetadata;
    user: UserRecord;
    event: WhatsAppInboundWebhookEvent;
    provider: WhatsAppProvider;
    appUrl?: string;
    aiProvider: CatalogueAiProvider;
    uploadStorage?: UploadStorage;
    now: string;
  },
): Promise<{
  productCreation: ProductCreationMetadata;
  state: string;
  outboundMessage: MessageEventRecord;
  merchant?: MerchantRecord;
  store?: StoreRecord;
  product?: ProductRecord;
  variant?: ProductVariantRecord;
  responseComposition?: GroundedBuyerDiscoveryResponse;
  toolExecution?: ConversationToolExecution;
}> {
  const { merchant, store } = await existingSellerWorkspace(db, input.user);

  const existing = input.metadata.productCreation;
  const answer = optional(input.event.body);

  if (input.event.messageType === "image" && input.event.media) {
    return await captureSellerProductImage(db, input, merchant, store, existing);
  }

  if (existing?.pendingImageUrl) {
    if (isUseProductPhoto(answer)) {
      const previous = existing.imageUrl;
      const next = { ...existing, imageUrl: existing.pendingImageUrl, pendingImageUrl: undefined };
      if (previous && previous !== next.imageUrl) await removeDraftSellerProductImage(db, input.uploadStorage, input.user.id, previous);
      if (isCompleteProductDraft(next)) {
        const complete = requireProductCreationDraft({ ...next, step: "confirm" });
        return await promptProductCreation(db, input, complete, productDraftConfirmationMessage(complete, "Photo saved as the current primary image."), "product_creation_confirm", { merchant, store });
      }
      return await promptProductDraftField(db, input, { ...next, step: "details" }, merchant, store, "Photo saved as the current primary image.");
    }
    if (isRemoveProductPhoto(answer)) {
      await removeDraftSellerProductImage(db, input.uploadStorage, input.user.id, existing.pendingImageUrl);
      const next = { ...existing, pendingImageUrl: undefined };
      if (isCompleteProductDraft(next)) {
        const complete = requireProductCreationDraft({ ...next, step: "confirm" });
        return await promptProductCreation(db, input, complete, productDraftConfirmationMessage(complete, "Photo removed. Nothing was published."), "product_creation_confirm", { merchant, store });
      }
      return await promptProductDraftField(db, input, { ...next, step: "details" }, merchant, store, "Photo removed.");
    }
    if (isKeepProductDraft(answer)) {
      return await promptProductCreation(db, input, existing, textInputPrompt("Draft saved with the photo waiting for your choice. Return to use or remove it before publishing."), "product_creation_draft_saved", { merchant, store });
    }
    return await promptProductCreation(db, input, existing, productPhotoReviewMessage("Use this photo or remove it before continuing. Nothing has been published."), "product_creation_photo_review", { merchant, store });
  }

  if (existing && isAddProductPhoto(answer)) {
    return await promptProductCreation(db, input, existing, productPhotoAttachmentPrompt(), "product_creation_photo_pending", { merchant, store });
  }

  if (existing && isContinueWithoutProductPhoto(answer)) {
    if (isCompleteProductDraft(existing)) {
      const complete = requireProductCreationDraft({ ...existing, step: "confirm" });
      return await promptProductCreation(db, input, complete, productDraftConfirmationMessage(complete), "product_creation_confirm", { merchant, store });
    }
    return await promptProductDraftField(db, input, { ...existing, step: "details" }, merchant, store, "Continuing without a photo.");
  }

  if (existing?.imageUrl && isRemoveProductPhoto(answer)) {
    await removeDraftSellerProductImage(db, input.uploadStorage, input.user.id, existing.imageUrl);
    const next = { ...existing, imageUrl: undefined };
    if (isCompleteProductDraft(next)) {
      const complete = requireProductCreationDraft({ ...next, step: "confirm" });
      return await promptProductCreation(db, input, complete, productDraftConfirmationMessage(complete, "Primary photo removed. Nothing was published."), "product_creation_confirm", { merchant, store });
    }
    return await promptProductDraftField(db, input, { ...next, step: "details" }, merchant, store, "Primary photo removed.");
  }

  if (!existing || existing.step === "completed") {
    if (!answer || isStartProductDraftAction(answer)) {
      return await promptProductCreation(
        db,
        input,
        { step: "details", checkpointId: `whatsapp-product-draft:${input.session.id}:${input.event.eventId}` },
        textInputPrompt("Let’s add your product. First, what should buyers call it?"),
      );
    }

    return await draftProductCreation(db, input, merchant, store);
  }

  if (existing.step === "details") {
    if (isKeepProductDraft(answer)) {
      return await promptProductCreation(db, input, existing, textInputPrompt("Draft saved. You can return later and continue this product."), "product_creation_draft_saved", { merchant, store });
    }
    if (isCompleteProductDraft(existing) && isReviewProductDraft(answer)) {
      const complete = requireProductCreationDraft({ ...existing, step: "confirm" });
      return await promptProductCreation(db, input, complete, productDraftConfirmationMessage(complete), "product_creation_confirm", { merchant, store });
    }
    return await collectProductDraftDetails(db, input, merchant, store, existing);
  }

  if (existing.step === "confirm" && isBoundProductPublishConfirmation(answer, existing)) {
    const draft = requireProductCreationDraft(clearProductPublishConfirmation(existing));
    const created = await publishSellerProductAction(db, {
      actorUserId: input.user.id,
      chatSessionId: input.session.id,
      merchantId: merchant.id,
      storeId: store.id,
      idempotencyKey: `seller-product:${draft.checkpointId}`,
      draftCheckpointId: draft.checkpointId,
      draft,
      mediaAvailable: async (imageUrl) => await sellerProductMediaAvailable(db, input.uploadStorage, input.user.id, imageUrl),
      now: new Date(input.now),
    });
    const publishedImageUrl = publicMediaUrl(created.product.images[0], input.appUrl);
    if (publishedImageUrl) {
      await insertOutboundWhatsAppMessage(db, input.session, input.provider, {
        messageType: "image",
        mediaUrl: publishedImageUrl,
        body: created.product.title,
      }, input.now);
    }
    const outboundMessage = await insertOutboundWhatsAppMessage(
      db,
      input.session,
      input.provider,
      productPublishedMessage(created.product, created.variant, merchant, store),
      input.now,
    );

    return {
      productCreation: { ...clearProductPublishConfirmation(existing), step: "completed", productId: created.product.id, variantId: created.variant.id },
      state: "product_creation_published",
      outboundMessage,
      merchant,
      store,
      product: created.product,
      variant: created.variant,
      responseComposition: composeGroundedSellerActionResponse({
        purpose: "seller_product_published",
        tool: "publish_seller_product",
        fact: created.fact,
        body: `Published: ${created.product.title} — ${created.variant.name}.`,
      }),
      toolExecution: { tool: "publish_seller_product", status: "executed", result: created.fact, evidence: { receiptId: created.receiptId } },
    };
  }

  if (existing.step === "confirm" && isBoundProductPublishCancellation(answer, existing)) {
    const draft = requireProductCreationDraft(existing);
    return await promptProductCreation(
      db,
      input,
      clearProductPublishConfirmation(existing),
      productDraftConfirmationMessage(draft, "Publication cancelled. Nothing was published."),
      "product_creation_confirm",
      { merchant, store },
    );
  }

  if (existing.step === "confirm" && hasBoundProductPublishConfirmation(existing)) {
    return await promptProductCreation(
      db,
      input,
      existing,
      productPublicationConfirmationMessage(
        requireProductCreationDraft(existing),
        "Use Confirm publish or Cancel below. Nothing has been published.",
      ),
      "product_creation_confirm",
      { merchant, store },
    );
  }

  if (existing.step === "confirm" && isProductPublicationActionPayload(answer)) {
    return await promptProductCreation(
      db,
      input,
      existing,
      productDraftConfirmationMessage(
        requireProductCreationDraft(existing),
        "That publication confirmation is no longer active. Nothing was published. Review the draft before trying again.",
      ),
      "product_creation_confirm",
      { merchant, store },
    );
  }

  if (existing.step === "confirm" && isProductPublishRequest(answer)) {
    const draft = requireProductCreationDraft(existing);
    const productCreation = { ...existing, publishConfirmationFor: randomUUID() };
    return {
      productCreation,
      state: "product_creation_confirm",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        productPublicationConfirmationMessage(requireProductCreationDraft(productCreation)),
        input.now,
      ),
      merchant,
      store,
    };
  }

  if (existing.step === "confirm" && isEditProductDraft(answer)) {
    return await promptProductCreation(db, input, { ...clearProductPublishConfirmation(existing), step: "details" }, productCorrectionMessage(), "product_creation_collect_details", { merchant, store });
  }

  if (existing.step === "confirm" && isKeepProductDraft(answer)) {
    return await promptProductCreation(
      db,
      input,
      clearProductPublishConfirmation(existing),
      textInputPrompt(`${requireProductCreationDraft(existing).title} is saved as a draft. Nothing was published. You can return later and continue this product.`),
      "product_creation_draft_saved",
      { merchant, store },
    );
  }

  return await promptProductCreation(
    db,
    input,
    existing,
    productDraftConfirmationMessage(
      requireProductCreationDraft(existing),
      "Use Publish, Edit details, or Keep as draft below. Nothing has been published.",
    ),
    "product_creation_confirm",
    { merchant, store },
  );
}

async function captureSellerProductImage(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    user: UserRecord;
    event: WhatsAppInboundWebhookEvent;
    provider: WhatsAppProvider;
    aiProvider: CatalogueAiProvider;
    uploadStorage?: UploadStorage;
    now: string;
  },
  merchant: MerchantRecord,
  store: StoreRecord,
  existing: ProductCreationMetadata | undefined,
) {
  const base: ProductCreationMetadata = !existing || existing.step === "completed"
    ? { step: "details", checkpointId: `whatsapp-product-draft:${input.session.id}:${input.event.eventId}` }
    : existing;
  if (!input.uploadStorage || !input.provider.downloadMedia || !input.event.media) {
    return await promptProductCreation(
      db,
      input,
      base,
      productPhotoFailureMessage(),
      base.step === "confirm" ? "product_creation_confirm" : "product_creation_collect_details",
      { merchant, store },
    );
  }

  let upload: Awaited<ReturnType<typeof createPrivateUpload>>;
  try {
    const file = await input.provider.downloadMedia(input.event.media);
    upload = await createPrivateUpload(db, input.uploadStorage, {
      file: { contentType: file.contentType, data: file.data, fileName: file.fileName },
      ownerUserId: input.user.id,
      purpose: "seller_product_image",
    });
  } catch {
    return await promptProductCreation(
      db,
      input,
      base,
      productPhotoFailureMessage(),
      base.step === "confirm" ? "product_creation_confirm" : "product_creation_collect_details",
      { merchant, store },
    );
  }

  let next = { ...base, pendingImageUrl: productImagePath(upload) };
  const caption = optional(input.event.body);
  if (caption) {
    try {
      const complete = input.aiProvider.generateProductDraft({ body: caption, messageType: "text", merchant, store });
      next = {
        ...next,
        step: "confirm",
        checkpointId: next.checkpointId ?? `whatsapp-product-draft:${input.session.id}:${input.event.eventId}`,
        title: complete.title,
        category: complete.category,
        description: complete.description,
        price: complete.price,
        stock: complete.stock,
      };
    } catch {
      // Keep every previously saved field when the optional caption is incomplete.
    }
  }
  if (base.pendingImageUrl && base.pendingImageUrl !== next.pendingImageUrl) {
    await removeDraftSellerProductImage(db, input.uploadStorage, input.user.id, base.pendingImageUrl);
  }
  return await promptProductCreation(db, input, next, productPhotoReviewMessage(), "product_creation_photo_review", { merchant, store });
}

function productPhotoFailureMessage(): WhatsAppOutboundMessageContent {
  return interactiveButtons("I couldn’t verify that photo, so I did not save it. Your other draft details are unchanged.", [
    { id: "Add photo", title: "Try photo again" },
    { id: "Continue without photo", title: "Continue without photo" },
  ]);
}

async function sellerProductMediaAvailable(db: AppDatabase, storage: UploadStorage | undefined, ownerUserId: string, imageUrl: string): Promise<boolean> {
  if (/^https:\/\//i.test(imageUrl)) return true;
  const uploadId = productImageIdFromPath(imageUrl);
  if (!uploadId || !storage) return false;
  const upload = await findPrivateUpload(db, uploadId);
  if (!upload || upload.ownerUserId !== ownerUserId || upload.purpose !== "seller_product_image") return false;
  try {
    await storage.get(upload.storageKey);
    return true;
  } catch (error) {
    if (error instanceof UploadStorageTimeoutError) throw error;
    return false;
  }
}

async function removeDraftSellerProductImage(db: AppDatabase, storage: UploadStorage | undefined, ownerUserId: string, imageUrl: string): Promise<void> {
  const uploadId = productImageIdFromPath(imageUrl);
  if (!uploadId || !storage) return;
  const upload = await findPrivateUpload(db, uploadId);
  if (upload?.ownerUserId === ownerUserId && upload.purpose === "seller_product_image") {
    await removePrivateUpload(db, storage, upload.id);
  }
}

function productPhotoAttachmentPrompt(): WhatsAppOutboundMessageContent {
  return interactiveButtons("Add a clear photo that shows the product. You can change it before publishing. Attach one JPG, PNG, or WEBP image up to 5 MB.", [
    { id: "Save and exit", title: "Save and exit" },
  ]);
}

function productPhotoReviewMessage(prefix?: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(`${prefix ? `${prefix}\n\n` : ""}Add a clear photo that shows the product. You can change it before publishing. This photo is waiting for your choice.`, [
    { id: "Use this photo", title: "Use this photo" },
    { id: "Remove", title: "Remove" },
    { id: "Save and exit", title: "Save and exit" },
  ]);
}

function isCompleteProductDraft(draft: ProductCreationMetadata): boolean {
  return !nextProductDraftField(draft);
}

async function draftProductCreation(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    event: WhatsAppInboundWebhookEvent;
    provider: WhatsAppProvider;
    aiProvider: CatalogueAiProvider;
    now: string;
  },
  merchant: MerchantRecord,
  store: StoreRecord,
) {
  try {
    const draft = input.aiProvider.generateProductDraft({
      body: input.event.body,
      mediaUrl: input.event.mediaUrl,
      messageType: input.event.messageType,
      merchant,
      store,
    });
    const productCreation: ProductCreationMetadata = {
      step: "confirm",
      checkpointId: `whatsapp-product-draft:${input.session.id}:${input.event.eventId}`,
      title: draft.title,
      category: draft.category,
      description: draft.description,
      price: draft.price,
      stock: draft.stock,
      imageUrl: draft.imageUrl,
    };

    return {
      productCreation,
      state: "product_creation_confirm",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        productDraftConfirmationMessage(draft),
        input.now,
      ),
      merchant,
      store,
    };
  } catch {
    return await promptProductCreation(
      db,
      input,
      { step: "details" },
      textInputPrompt(productDraftRecoveryPrompt(input.event)),
    );
  }
}

async function collectProductDraftDetails(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    event: WhatsAppInboundWebhookEvent;
    provider: WhatsAppProvider;
    aiProvider: CatalogueAiProvider;
    now: string;
  },
  merchant: MerchantRecord,
  store: StoreRecord,
  existing: ProductCreationMetadata,
) {
  const answer = optional(input.event.body);
  if (!answer) return promptProductDraftField(db, input, existing, merchant, store);

  const explicit = explicitProductDraftValues(answer);
  const explicitlySaved = [
    explicit.title !== undefined ? "name" : undefined,
    explicit.category !== undefined ? "category" : undefined,
    explicit.description !== undefined ? "description" : undefined,
    explicit.price !== undefined ? "price" : undefined,
    explicit.stock !== undefined ? "stock" : undefined,
  ].filter((value): value is string => Boolean(value));
  if (explicitlySaved.length > 0) {
    let next: ProductCreationMetadata = {
      ...existing,
      checkpointId: existing.checkpointId ?? `whatsapp-product-draft:${input.session.id}:${input.event.eventId}`,
      ...(explicit.title !== undefined ? { title: explicit.title } : {}),
      ...(explicit.category !== undefined ? { category: explicit.category } : {}),
      ...(explicit.description !== undefined ? { description: explicit.description } : {}),
      ...(explicit.price !== undefined ? { price: explicit.price } : {}),
      ...(explicit.stock !== undefined ? { stock: explicit.stock } : {}),
    };
    const canCompleteFreeFormDraft = explicit.title !== undefined
      || (explicit.price !== undefined && explicit.stock !== undefined && explicit.category === undefined && explicit.description === undefined);
    if (canCompleteFreeFormDraft) {
      try {
        const generated = input.aiProvider.generateProductDraft({
          body: input.event.body,
          mediaUrl: input.event.mediaUrl,
          messageType: input.event.messageType,
          merchant,
          store,
        });
        next = {
          ...next,
          title: explicit.title ?? generated.title,
          category: next.category ?? generated.category,
          description: next.description ?? generated.description,
          price: next.price ?? generated.price,
          stock: next.stock ?? generated.stock,
          imageUrl: next.imageUrl ?? generated.imageUrl,
        };
        if (!nextProductDraftField(next)) {
          const complete = requireProductCreationDraft({ ...next, step: "confirm" });
          return {
            productCreation: complete,
            state: "product_creation_confirm",
            outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, productDraftConfirmationMessage(complete), input.now),
            merchant,
            store,
          };
        }
      } catch {
        // Keep the explicitly parsed facts and ask only for the next missing field.
      }
    }
    if (!nextProductDraftField(next)) {
      const complete = requireProductCreationDraft({ ...next, step: "confirm" });
      return {
        productCreation: complete,
        state: "product_creation_confirm",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, productDraftConfirmationMessage(complete), input.now),
        merchant,
        store,
      };
    }
    return promptProductDraftField(db, input, next, merchant, store, `${sentenceCase(humanList(explicitlySaved))} saved.`);
  }

  try {
    const complete = input.aiProvider.generateProductDraft({
      body: input.event.body,
      mediaUrl: input.event.mediaUrl,
      messageType: input.event.messageType,
      merchant,
      store,
    });
    const productCreation: ProductCreationMetadata = {
      step: "confirm",
      checkpointId: existing.checkpointId ?? `whatsapp-product-draft:${input.session.id}:${input.event.eventId}`,
      title: complete.title,
      category: complete.category,
      description: complete.description,
      price: complete.price,
      stock: complete.stock,
      imageUrl: complete.imageUrl,
    };
    return {
      productCreation,
      state: "product_creation_confirm",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, productDraftConfirmationMessage(complete), input.now),
      merchant,
      store,
    };
  } catch {
    // A partial answer is handled below without discarding previously valid fields.
  }

  const field = nextProductDraftField(existing);
  if (!field) {
    return promptProductCreation(db, input, existing, productCorrectionMessage(), "product_creation_collect_details", { merchant, store });
  }
  const next: ProductCreationMetadata = { ...existing, checkpointId: existing.checkpointId ?? `whatsapp-product-draft:${input.session.id}:${input.event.eventId}` };
  if (field === "title") {
    const title = conciseProductField(answer, 120);
    if (!title || isStartProductDraftAction(title)) return promptProductDraftField(db, input, existing, merchant, store, "Please enter the product name buyers should see.");
    next.title = titleCase(title);
  } else if (field === "category") {
    const category = conciseProductField(answer, 60);
    if (!category) return promptProductDraftField(db, input, existing, merchant, store, "Please enter a product category.");
    next.category = category.toLowerCase();
  } else if (field === "description") {
    const description = conciseProductField(answer, 500);
    if (!description) return promptProductDraftField(db, input, existing, merchant, store, "Please add a short, truthful product description.");
    next.description = description;
  } else if (field === "price") {
    const price = parseNairaMinor(answer);
    if (price === undefined || price <= 0) return promptProductDraftField(db, input, existing, merchant, store, "Please enter the price in naira, for example ₦25,000.");
    next.price = price;
  } else {
    const stock = parseStock(answer) ?? positiveCount(answer.trim());
    if (stock === undefined) return promptProductDraftField(db, input, existing, merchant, store, "Please enter a whole stock quantity, for example 3.");
    next.stock = stock;
  }

  if (!nextProductDraftField(next)) {
    const complete = requireProductCreationDraft({ ...next, step: "confirm" });
    return {
      productCreation: complete,
      state: "product_creation_confirm",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, productDraftConfirmationMessage(complete), input.now),
      merchant,
      store,
    };
  }
  return promptProductDraftField(db, input, next, merchant, store, "Draft saved.");
}

async function promptProductDraftField(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; now: string },
  draft: ProductCreationMetadata,
  merchant: MerchantRecord,
  store: StoreRecord,
  notice?: string,
) {
  const field = nextProductDraftField(draft) ?? "title";
  const prompt = {
    title: "Let’s add your product. First, what should buyers call it?",
    category: "Next, add the product category.",
    description: "Next, add a short, truthful description.",
    price: "Next, enter the price in naira, for example ₦25,000.",
    stock: "Next, how many are available?",
  }[field];
  return promptProductCreation(
    db,
    input,
    draft,
    textInputPrompt(`${notice ? `${notice} ` : ""}${prompt}`),
    "product_creation_collect_details",
    { merchant, store },
  );
}

function explicitProductDraftValues(value: string): Pick<ProductCreationMetadata, "title" | "category" | "description" | "price" | "stock"> {
  const title = labelledProductDraftValue(value, "(?:(?:product|item)\\s+name|name|title)", 120)?.replace(/[.!?]+$/, "").trim();
  const category = labelledProductDraftValue(value, "category", 60)?.toLowerCase();
  const description = labelledProductDraftValue(value, "(?:description|details)", 500);
  const price = /(?:₦|#\s*\d|\b\d+(?:\.\d+)?k\b|\b(?:ngn|naira|price|cost)\b|\b(?:sells?|selling|goes?)\s+for\b)/i.test(value)
    ? parseNairaMinor(value)
    : undefined;
  const stock = /\b(?:stock|available|availability|quantity|qty|packs?|pieces?|pcs?|units?|items?|bottles?|bags?|pairs?|sets?|cartons?|boxes?|we\s+have)\b/i.test(value)
    ? parseStock(value)
    : undefined;
  return { ...(title ? { title: titleCase(title) } : {}), ...(category ? { category } : {}), ...(description ? { description } : {}), price, stock };
}

function labelledProductDraftValue(value: string, labelPattern: string, maxLength: number): string | undefined {
  const nextLabel = "(?:(?:product|item)\\s+name|name|title|category|description|details|price|cost|stock|quantity|qty)";
  const match = value.match(new RegExp(`\\b(?:${labelPattern})\\s*(?:is\\b|:|=|-)\\s*([\\s\\S]+?)(?=(?<!\\s)\\s+${nextLabel}\\s*(?:is\\b|:|=|-)|[,;\\n]|$)`, "i"));
  return conciseProductField(match?.[1] ?? "", maxLength);
}

function nextProductDraftField(draft: ProductCreationMetadata): "title" | "category" | "description" | "price" | "stock" | undefined {
  if (!draft.title?.trim()) return "title";
  if (!draft.category?.trim()) return "category";
  if (!draft.description?.trim()) return "description";
  if (draft.price === undefined) return "price";
  if (draft.stock === undefined) return "stock";
  return undefined;
}

function conciseProductField(value: string, maxLength: number): string | undefined {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, maxLength) : undefined;
}

function isStartProductDraftAction(value: string): boolean {
  const intentWords = new Set(["abeg", "i", "me", "my", "wan", "want", "wanna", "to", "please", "pls", "now", "sharp", "o", "na", "a", "this", "new"]);
  const meaningful = value
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word && !intentWords.has(word));
  return /^(?:add|sell|create|list) (?:product|item)$/.test(meaningful.join(" "));
}

async function promptProductCreation(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    provider: WhatsAppProvider;
    now: string;
  },
  productCreation: ProductCreationMetadata,
  body: WhatsAppOutboundMessageContent,
  state = "product_creation_collect_details",
  seller?: { merchant: MerchantRecord; store: StoreRecord },
) {
  return {
    productCreation,
    state,
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, body, input.now),
    merchant: seller?.merchant,
    store: seller?.store,
  };
}

export async function sendWhatsAppMessage(
  db: AppDatabase,
  input: WhatsAppOutboundMessage & {
    provider?: WhatsAppProvider;
  },
): Promise<{ session: ChatSessionRecord; message: MessageEventRecord; delivery: WhatsAppOutboundDelivery }> {
  const provider = input.provider ?? mockWhatsAppProvider;

  assertMessageType(input.messageType);
  requireMessageContent(input.body, input.mediaUrl, input.interactive, input.location);

  const delivery = await provider.sendMessage({
    toPhoneNumber: required(input.toPhoneNumber, "Recipient phone number"),
    messageType: input.messageType,
    body: optional(input.body),
    mediaUrl: optional(input.mediaUrl),
    fileName: optional(input.fileName),
    location: input.location,
    interactive: input.interactive,
  });
  const now = new Date().toISOString();
  const body = outboundMessageBody(input);

  return db.transaction(async (transaction) => {
    const session = await getOrCreateWhatsAppSession(transaction, input.toPhoneNumber, now);
    const messageId = createSortableId(new Date(now));

    await transaction.execute(
      `INSERT INTO message_events (
        id, chat_session_id, provider, direction, provider_message_id, message_type, body,
        media_url, parsed_intent, ai_response_id, raw_payload, created_at
      ) VALUES ($1, $2, $3, 'outbound', $4, $5, $6, $7, NULL, NULL, $8, $9)`,
      [messageId,
      session.id,
      provider.name,
      required(delivery.providerMessageId, "Provider message id"),
      input.messageType,
      nullable(body),
      nullable(input.mediaUrl),
      JSON.stringify({
        delivery: delivery.rawPayload ?? delivery,
        outbound: {
          messageType: input.messageType,
          body: optional(input.body),
          mediaUrl: optional(input.mediaUrl),
          interactive: input.interactive,
        },
      }),
      now],
    );

    await transaction.execute("UPDATE chat_sessions SET last_message_at = $1 WHERE id = $2", [now, session.id]);

    const updatedSession = await getChatSession(transaction, session.id);
    const message = await getMessageEvent(transaction, messageId);
    return { session: updatedSession, message, delivery };
  });
}

export async function getChatSession(db: AppDatabase, id: string): Promise<ChatSessionRecord> {
  const row = await db.queryOne<ChatSessionRow>("SELECT * FROM chat_sessions WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Chat session not found: ${id}`);
  }

  return mapChatSession(row);
}

export async function messageEventsForSession(db: AppDatabase, chatSessionId: string): Promise<MessageEventRecord[]> {
  return (await db.query<MessageEventRow>(
    "SELECT * FROM message_events WHERE chat_session_id = $1 ORDER BY created_at ASC, id ASC",
    [chatSessionId],
  )).map(mapMessageEvent);
}

async function latestWhatsAppSession(db: AppDatabase, phoneNumber: string, conversationIdentity?: string): Promise<ChatSessionRecord | undefined> {
  const identity = conversationIdentity ?? `whatsapp:${required(phoneNumber, "Phone number")}`;
  const row = await db.queryOne<ChatSessionRow>(
    "SELECT * FROM chat_sessions WHERE conversation_identity = $1 ORDER BY last_message_at DESC, id DESC LIMIT 1",
    [identity],
  );
  return row ? mapChatSession(row) : undefined;
}

async function latestWhatsAppDomainSession(
  db: AppDatabase,
  phoneNumber: string,
  domain: "commerce" | "homes",
): Promise<ChatSessionRecord | undefined> {
  const normalizedPhoneNumber = required(phoneNumber, "Phone number");
  const row = await db.queryOne<ChatSessionRow>(
    `SELECT * FROM chat_sessions
     WHERE channel = 'whatsapp' AND phone_number = $1 AND tenant_id = 'neo' AND domain = $2
     ORDER BY CASE WHEN conversation_identity = 'whatsapp:' || phone_number THEN 1 ELSE 0 END,
              last_message_at DESC, id DESC
     LIMIT 1`,
    [normalizedPhoneNumber, domain],
  );
  return row ? mapChatSession(row) : undefined;
}

async function getOrCreateWhatsAppSession(db: AppDatabase, phoneNumber: string, now: string, conversationIdentity?: string): Promise<ChatSessionRecord> {
  const normalizedPhoneNumber = required(phoneNumber, "Phone number");
  const identity = conversationIdentity ?? `whatsapp:${normalizedPhoneNumber}`;
  const existing = await latestWhatsAppSession(db, normalizedPhoneNumber, identity);

  if (existing) {
    return existing;
  }

  const sessionId = randomUUID();

  await db.execute(
    `INSERT INTO chat_sessions (
      id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json, started_at, last_message_at,
      conversation_identity, platform_conversation_id, state_version, state_schema_version, automation_status
    ) VALUES ($1, 'whatsapp', NULL, $2, 'unknown', NULL, 'new', NULL, $3, $4, $5, $6, 0, 1, 'active')
    ON CONFLICT (conversation_identity) DO NOTHING`,
    [sessionId, normalizedPhoneNumber, now, now, identity, sessionId],
  );

  // Another message to the same number may have created the chat first. Then this one uses that chat.
  return await latestWhatsAppSession(db, normalizedPhoneNumber, identity) ?? await getChatSession(db, sessionId);
}

async function findOrCreateWhatsAppUser(db: AppDatabase, phoneNumber: string, purpose: "seller" | "assistant", now: string, route?: WhatsAppInboundWebhookEvent["channelRoute"]): Promise<UserRecord> {
  const normalizedPhoneNumber = required(phoneNumber, "Phone number");
  // A route-bound first contact resolves the canonical user under the identity lock, so a
  // number already known from Homes keeps one user ID. An excluded claim (alias conflict,
  // suspended or erased owner) may reuse only its exact existing row and never creates one.
  // Only first-party tenants share the canonical identity; a workspace route keeps the legacy lookup.
  const canonical = route?.domain === "commerce" && await isCanonicalParticipantTenant(db, route.tenantId)
    ? canonicalEntryFromVerifiedRoute(route, normalizedPhoneNumber) : undefined;
  const resolved = canonical ? await resolveCanonicalParticipant(db, canonical, { now }) : undefined;
  const existing = resolved ? await getUser(db, resolved.userId) : await findUserByPhoneNumber(db, normalizedPhoneNumber);
  if (canonical && !resolved && (purpose === "seller" || !existing || (await db.queryOne<{ identity_state: string }>("SELECT identity_state FROM users WHERE id = $1", [existing.id]))?.identity_state !== "active")) {
    throw new Error("This WhatsApp number needs an identity review before Neo can continue.");
  }

  if (existing) return existing;

  // Messaging Neo gives nobody a role. becomesBuyer adds one when there is something to show for it.
  const participant = await insertCanonicalUser(db, normalizedPhoneNumber, now);
  if (!participant) throw new Error("This WhatsApp number needs an identity review before Neo can continue.");
  return getUser(db, participant.id);
}

/** A search is a question. Someone is a buyer once they have a cart, an order, a saved item or a place in a group deal. */
async function becomesBuyer(db: AppDatabase, userId: string): Promise<boolean> {
  return Boolean(await db.queryOne(`SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM carts WHERE buyer_id = $1)
    OR EXISTS (SELECT 1 FROM orders WHERE buyer_id = $1) OR EXISTS (SELECT 1 FROM buyer_saved_intents WHERE buyer_id = $1)
    OR EXISTS (SELECT 1 FROM group_deal_participants WHERE buyer_id = $1)`, [userId]));
}

async function advanceSellerRegistration(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    metadata: ChatMetadata;
    user: UserRecord;
    body: string | undefined;
    provider: WhatsAppProvider;
    handoffRequest?: boolean;
    verificationRequest?: boolean;
    verificationConsentMissing?: boolean;
    sensitiveIdentityMessage?: boolean;
    sourceEventId: string;
    verificationFlowId?: string;
    flowTokenSecret?: string;
    identityVerification?: MerchantNinVerificationOutcome;
    appUrl?: string;
    catalogImportEnabled?: boolean;
    attentionEnabled?: boolean;
    payoutTransfersEnabled?: boolean;
    now: string;
  },
): Promise<{
  sellerRegistration: SellerRegistrationMetadata;
  state: string;
  outboundMessage: MessageEventRecord;
  merchant?: MerchantRecord;
  store?: StoreRecord;
  responseComposition?: GroundedBuyerDiscoveryResponse;
  toolExecution?: ConversationToolExecution;
}> {
  if (input.handoffRequest) {
    const { merchant, store } = await existingSellerWorkspace(db, input.user);
    const challenge = await createSellerAuthChallenge(db, input.user.phoneNumber);
    const current = merchant.pickupAddressId ? "Review or update your current private courier handoff point." : "Add a private courier handoff point so buyers can get a delivery price.";
    return {
      sellerRegistration: { step: "completed", merchantId: merchant.id, storeId: store.id },
      state: "seller_handoff_setup",
      outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, securePageMessage(
        `${current} It can be your home, workspace, warehouse, an agreed rider pickup point, or a drop-off point. Buyers will not see it as a public shop address.`,
        merchant.pickupAddressId ? "Review handoff" : "Add handoff",
        sellerVerifyPath(challenge, { returnTo: "/seller/handoff" }),
        input.appUrl,
      ), input.now),
      merchant,
      store,
    };
  }
  if (input.verificationConsentMissing) {
    return {
      sellerRegistration: input.metadata.sellerRegistration ?? { step: "completed" },
      state: "seller_verification_consent_required",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        textInputPrompt("Verification was not started. Confirm that you consent to continue in the protected verification flow; never send identity or bank secrets in chat."),
        input.now,
      ),
    };
  }
  if (input.sensitiveIdentityMessage && !input.verificationRequest) {
    return {
      sellerRegistration: input.metadata.sellerRegistration ?? { step: "completed" },
      state: "seller_verification_protected_input_required",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        textInputPrompt("I removed the identity number from this chat. Never send BVN, NIN, account numbers, OTPs, provider tokens, or identity documents here. Ask to verify your shop when you are ready to continue in the protected flow."),
        input.now,
      ),
    };
  }
  if (input.verificationRequest) {
    const { merchant, store } = await existingSellerWorkspace(db, input.user);
    if (input.identityVerification) {
      const updated = await getMerchant(db, merchant.id);
      const verified = input.identityVerification.status === "verified" && updated.verificationStatus === "verified" && updated.kycLevel === "identity_verified";
      const body = verified
        ? `${store.name} is identity verified. Dojah matched the NIN name and registered phone to this WhatsApp seller. Neo permanently removed the submitted NIN after the check.`
        : input.identityVerification.status === "rejected"
          ? "The identity check did not match both the submitted legal name and this WhatsApp number. The NIN was removed. Review your NIMC details, then start a fresh verification Flow."
          : "The identity provider could not complete the check. The NIN was removed. Start a fresh verification Flow when the provider is available.";
      return {
        sellerRegistration: { step: "completed", merchantId: merchant.id, storeId: store.id },
        state: verified ? "seller_verification_complete" : "seller_verification_retry_required",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, verified ? sellerActionMenuMessage(body) : textInputPrompt(body), input.now),
        merchant: updated,
        store,
      };
    }
    const action = await openSellerProtectedHandoffAction(db, {
      actorUserId: input.user.id,
      merchantId: merchant.id,
      storeId: store.id,
      explicitConsent: true,
      idempotencyKey: input.sourceEventId,
      transfersEnabled: input.payoutTransfersEnabled,
      now: new Date(input.now),
    });
    const responseBody = action.fact.verificationStatus === "verified"
      ? `${store.name} is already verified. No identity data was accepted in chat and no provider was contacted or money moved.`
      : "Identity verification is ready in WhatsApp. Enter the NIN only inside the signed Flow; never send it as a chat message. No BVN is required.";
    const responseComposition = composeGroundedSellerActionResponse({ purpose: "seller_protected_handoff_ready", tool: "open_seller_protected_handoff", fact: action.fact, body: responseBody });
    if (action.fact.verificationStatus === "verified") {
      return {
        sellerRegistration: { step: "completed", merchantId: merchant.id, storeId: store.id },
        state: "seller_verification_complete",
        outboundMessage: await insertOutboundWhatsAppMessage(
          db,
          input.session,
          input.provider,
          sellerActionMenuMessage(responseComposition.body),
          input.now,
        ),
        merchant: action.merchant,
        store,
        responseComposition,
        toolExecution: { tool: "open_seller_protected_handoff", status: "executed", result: action.fact, evidence: { receiptId: action.receiptId } },
      };
    }
    if (!input.verificationFlowId || !input.flowTokenSecret) {
      return {
        sellerRegistration: { step: "completed", merchantId: action.merchant.id, storeId: store.id },
        state: "seller_verification_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt("Seller identity verification is unavailable because the signed WhatsApp Flow is not configured. No identity data was collected."), input.now),
        merchant: action.merchant,
        store,
        responseComposition,
        toolExecution: { tool: "open_seller_protected_handoff", status: "executed", result: action.fact, evidence: { receiptId: action.receiptId } },
      };
    }
    return {
      sellerRegistration: { step: "completed", merchantId: action.merchant.id, storeId: store.id },
      state: "seller_verification_pending",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        whatsappFlowMessage(
          responseComposition.body,
          "Verify shop",
          input.verificationFlowId,
          sellerIdentityFlowToken({ secret: input.flowTokenSecret, session: input.session, user: input.user, merchantId: action.merchant.id, now: input.now }),
          SELLER_IDENTITY_FLOW_START_SCREEN,
          "Dojah checks NIN name and registered phone. No BVN is requested.",
        ),
        input.now,
      ),
      merchant: action.merchant,
      store,
      responseComposition,
      toolExecution: { tool: "open_seller_protected_handoff", status: "executed", result: action.fact, evidence: { receiptId: action.receiptId } },
    };
  }

  const { merchant, store } = await existingSellerWorkspace(db, input.user);
  const shopNameStep = isInitialSellerEntryRequest(input.body) || isStartFreshShopRequest(input.body)
    ? undefined : input.metadata.sellerRegistration?.step;
  if (isShopNameChangeRequest(input.body) || shopNameStep === "shop_name" || shopNameStep === "shop_name_confirm") {
    const cancelled = isShopNameChangeCancellation(input.body);
    if (cancelled) {
      const workspace = await sellerWorkspaceEntryMessage(db, {
        user: input.user,
        merchant,
        store,
        appUrl: input.appUrl,
        attentionEnabled: input.attentionEnabled === true,
        returning: true,
      });
      return {
        sellerRegistration: { step: "completed", merchantId: merchant.id, storeId: store.id },
        state: "seller_shop_name_change_cancelled",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, prependMessageBody(workspace, `${store.name} stays unchanged.`), input.now),
        merchant,
        store,
      };
    }
    if (store.nameChangedAt) {
      const workspace = await sellerWorkspaceEntryMessage(db, {
        user: input.user,
        merchant,
        store,
        appUrl: input.appUrl,
        attentionEnabled: input.attentionEnabled === true,
        returning: true,
      });
      return {
        sellerRegistration: { step: "completed", merchantId: merchant.id, storeId: store.id },
        state: "seller_shop_name_change_already_used",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, prependMessageBody(workspace, `Your one shop-name change has already been used. ${store.name} stays unchanged.`), input.now),
        merchant,
        store,
      };
    }
    const pending = input.metadata.sellerRegistration;
    if (pending?.step === "shop_name_confirm" && isBoundShopNameConfirmation(input.body, pending)) {
      const changed = await changeSellerShopNameOnceAction(db, {
        actorUserId: input.user.id,
        merchantId: merchant.id,
        storeId: store.id,
        name: required(pending.proposedShopName, "Proposed shop name"),
        now: new Date(input.now),
      });
      const workspace = await sellerWorkspaceEntryMessage(db, {
        user: input.user,
        merchant: changed.merchant,
        store: changed.store,
        appUrl: input.appUrl,
        attentionEnabled: input.attentionEnabled === true,
        returning: true,
      });
      return {
        sellerRegistration: { step: "completed", merchantId: changed.merchant.id, storeId: changed.store.id },
        state: "seller_shop_name_changed",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, prependMessageBody(workspace, `Your shop is now ${changed.store.name}. This was your one allowed name change.`), input.now),
        merchant: changed.merchant,
        store: changed.store,
      };
    }
    if (isShopNameChangeRequest(input.body) && shopNameStep !== "shop_name" && shopNameStep !== "shop_name_confirm") {
      return {
        sellerRegistration: { step: "shop_name", merchantId: merchant.id, storeId: store.id },
        state: "seller_shop_name_collect",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(`Your shop is currently ${store.name}. Send the new name. You can change it only once.`), input.now),
        merchant,
        store,
      };
    }
    try {
      const proposedShopName = normalizeSellerShopName(required(input.body, "Shop name"));
      if (proposedShopName.toLocaleLowerCase("en-NG") === store.name.toLocaleLowerCase("en-NG")) {
        throw new Error("Send a different shop name, or cancel.");
      }
      const shopNameConfirmationId = randomUUID();
      return {
        sellerRegistration: { step: "shop_name_confirm", merchantId: merchant.id, storeId: store.id, proposedShopName, shopNameConfirmationId },
        state: "seller_shop_name_confirm",
        outboundMessage: await insertOutboundWhatsAppMessage(
          db,
          input.session,
          input.provider,
          interactiveButtons(`Change your shop name from ${store.name} to ${proposedShopName}? You can do this only once.`, [
            { id: shopNameConfirmationActionId(shopNameConfirmationId), title: "Confirm shop name" },
            { id: "Cancel shop name", title: "Cancel" },
          ]),
          input.now,
        ),
        merchant,
        store,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Send a valid shop name.";
      return {
        sellerRegistration: { step: "shop_name", merchantId: merchant.id, storeId: store.id },
        state: "seller_shop_name_collect",
        outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(`${reason} Send a new shop name, or type Cancel.`), input.now),
        merchant,
        store,
      };
    }
  }
  if (isConnectExistingShopRequest(input.body)) {
    if (!input.catalogImportEnabled || !input.appUrl) {
      return {
        sellerRegistration: { step: "completed", merchantId: merchant.id, storeId: store.id },
        state: "seller_catalog_connection_unavailable",
        outboundMessage: await insertOutboundWhatsAppMessage(
          db,
          input.session,
          input.provider,
          interactiveButtons("Connecting an existing Meta shop is not available in this rollout. Your Neo shop is saved.", [
            { id: "Get Help", title: "Get help" },
          ]),
          input.now,
        ),
        merchant,
        store,
      };
    }
    const challenge = await createSellerAuthChallenge(db, input.user.phoneNumber);
    return {
      sellerRegistration: { step: "completed", merchantId: merchant.id, storeId: store.id },
      state: "seller_catalog_connection_handoff",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        securePageMessage(
          "Continue in Neo’s protected seller workspace. Meta authorization, catalog selection, conflict review, and draft import happen there. Nothing is published automatically.",
          "Connect shop",
          sellerVerifyPath(challenge, { returnTo: "/seller/catalogue/connect" }),
          input.appUrl,
        ),
        input.now,
      ),
      merchant,
      store,
    };
  }
  const message = await sellerWorkspaceEntryMessage(db, {
    user: input.user,
    merchant,
    store,
    appUrl: input.appUrl,
    attentionEnabled: input.attentionEnabled === true,
    returning: true,
  });
  return {
    sellerRegistration: { step: "completed", merchantId: merchant.id, storeId: store.id },
    state: "seller_workspace_ready",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, message, input.now),
    merchant,
    store,
  };
}

async function existingSellerMerchant(db: AppDatabase, user: UserRecord): Promise<MerchantRecord> {
  const merchant = await merchantForOwner(db, user.id);
  if (!merchant) throw new Error("No existing shop for this account.");
  return merchant;
}

async function sellerWorkspace(db: AppDatabase, userId: string) {
  const merchant = await merchantForOwner(db, userId);
  const store = merchant && await storeForMerchant(db, merchant.id);
  return merchant && store ? { merchant, store } : undefined;
}

async function existingSellerWorkspace(db: AppDatabase, user: UserRecord) {
  const workspace = await sellerWorkspace(db, user.id);
  if (!workspace) throw new Error("No existing store for this account.");
  return workspace;
}

async function insertOutboundWhatsAppMessage(
  db: AppDatabase,
  session: ChatSessionRecord,
  provider: WhatsAppProvider,
  message: WhatsAppOutboundMessageContent,
  now: string,
): Promise<MessageEventRecord> {
  const turn = choicesByTurn.getStore();
  const bound = turn?.sessionId === session.id
    ? bindChoices(message, { sessionId: session.id, seed: `${turn.eventId}:${++turn.sends}`, now, ttlMs: ACTIVE_CONVERSATION_TTL_MS })
    : undefined;
  const outboundMessage = normalizeOutboundMessage(session, bound?.content ?? message);
  const delivery = await provider.sendMessage(outboundMessage);
  const messageId = createSortableId(new Date(now));
  if (turn && bound) turn.sent = { offer: bound.offer, messageId };
  if (turn?.sessionId === session.id) turn.messageIds.push(messageId);
  const body = outboundMessageBody(outboundMessage);

  await db.execute(
    `INSERT INTO message_events (
      id, chat_session_id, provider, direction, provider_message_id, message_type, body,
      media_url, parsed_intent, ai_response_id, raw_payload, created_at
    ) VALUES ($1, $2, $3, 'outbound', $4, $5, $6, $7, NULL, NULL, $8, $9)`,
    [messageId,
    session.id,
    provider.name,
    required(delivery.providerMessageId, "Provider message id"),
    outboundMessage.messageType,
    nullable(body),
    nullable(outboundMessage.mediaUrl),
    JSON.stringify(delivery.rawPayload ?? delivery),
    now],
  );

  return getMessageEvent(db, messageId);
}

async function insertOrderProductImage(
  db: AppDatabase,
  session: ChatSessionRecord,
  provider: WhatsAppProvider,
  order: OrderRecord,
  appUrl: string | undefined,
  now: string,
): Promise<MessageEventRecord | undefined> {
  const mediaUrl = publicMediaUrl(order.items[0]?.imageSnapshot, appUrl);
  if (!mediaUrl) return undefined;
  return await insertOutboundWhatsAppMessage(db, session, provider, {
    messageType: "image",
    mediaUrl,
    body: sellerOrderName(order),
  }, now);
}

async function insertOrderContextMessage(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; appUrl?: string; now: string },
  order: OrderRecord,
  message: WhatsAppOutboundMessageContent,
): Promise<MessageEventRecord> {
  await insertOrderProductImage(db, input.session, input.provider, order, input.appUrl, input.now);
  return await insertOutboundWhatsAppMessage(db, input.session, input.provider, message, input.now);
}

function readChatMetadata(session: ChatSessionRecord): ChatMetadata {
  return (session.metadata ?? {}) as ChatMetadata;
}

// Only a completed Save request button from the immediately preceding search on this number qualifies.
async function previousPriceSearch(db: AppDatabase, session: ChatSessionRecord, event: WhatsAppInboundWebhookEvent, now: string) {
  const route = event.channelRoute;
  if (!route?.accountId || !route.addressId || !session.userId || session.phoneNumber !== event.fromPhoneNumber || session.automationStatus === "paused"
      || !session.latestProcessedEventId || isInactiveConversation(session.lastMessageAt, now)) return;
  const { buyerDiscovery, presentation } = readChatMetadata(session);
  const offer = buyerDiscovery?.saveOffer;
  const choice = presentation?.choiceOffer;
  if (!offer || buyerDiscovery.recommendations?.length || !presentation?.choiceMessageId || !choice) return;
  const button = choice.controls.find(c => c.kind === "choice"
    && choice.interaction.choices[c.choiceIndex]?.action.args.reply === `saved-request:offer:${offer.id}`);
  if (!button) return;
  const previous = await db.queryOne<{ body: string }>(
    `SELECT i.body FROM message_events i
     JOIN message_events o ON o.chat_session_id = i.chat_session_id AND o.created_at = i.created_at
     JOIN outbox_commands c ON c.id = o.raw_payload::jsonb->>'commandId'
     JOIN users u ON u.id = $3 AND u.phone_number = $4 AND u.identity_state = 'active'
     WHERE i.chat_session_id = $1 AND i.direction = 'inbound' AND i.message_type = 'text'
       AND o.direction = 'outbound' AND o.id = $2 AND o.provider_message_id NOT LIKE 'superseded:%'
       AND c.status = 'completed' AND c.tenant_id = $5 AND c.canonical_payload_json::jsonb @> $6::jsonb
       AND NOT EXISTS (SELECT 1 FROM message_events later WHERE later.chat_session_id = $1 AND later.created_at > o.created_at)`,
    [session.id, presentation.choiceMessageId, session.userId, event.fromPhoneNumber, route.tenantId,
      JSON.stringify({ sourceEventId: session.latestProcessedEventId, message: {
        toPhoneNumber: event.fromPhoneNumber,
        channelAddress: { routeId: route.routeId, businessAccountId: route.accountId, phoneNumberId: route.addressId },
        interactive: { buttons: [{ id: button.controlId }] },
      } })]);
  return priceTrackOffer(event.body, offer, previous?.body) ? offer : undefined;
}

const SEARCHED = "searched:";

/**
 * The shopping search an active chat's latest reply answered with links. `product` is what the planner named for that
 * search, and is absent when it named none. Anything Neo has said since replaces it.
 */
async function linkedSearch(db: AppDatabase, session: ChatSessionRecord, event: WhatsAppInboundWebhookEvent, now: string) {
  if (!session.userId || session.phoneNumber !== event.fromPhoneNumber || session.automationStatus === "paused"
      || isInactiveConversation(session.lastMessageAt, now)) return;
  const last = await db.queryOne<{ parsed_intent: string | null; provider_message_id: string }>(
    `SELECT m.parsed_intent, m.provider_message_id FROM message_events m
     JOIN users u ON u.id = $2 AND u.phone_number = $3 AND u.identity_state = 'active'
     WHERE m.chat_session_id = $1 AND m.direction = 'outbound' AND m.created_at >= $4 AND m.created_at >= u.created_at
     ORDER BY m.created_at DESC, m.id DESC LIMIT 1`,
    [session.id, session.userId, event.fromPhoneNumber, new Date(Date.parse(now) - ACTIVE_CONVERSATION_TTL_MS).toISOString()]);
  // An answer still queued, failed or replaced was never seen, so it offers nothing.
  if (!last || /^(?:outbox|superseded):/.test(last.provider_message_id)) return;
  const mark = last.parsed_intent?.split(" ").find((value) => value.startsWith(SEARCHED));
  return mark === undefined ? undefined : { product: decodeURIComponent(mark.slice(SEARCHED.length)) || undefined };
}

async function latestInboundMessageBody(db: AppDatabase, chatSessionId: string): Promise<string | undefined> {
  const row = await db.queryOne<{ body: string | null }>(
    `SELECT body FROM message_events
     WHERE chat_session_id = $1 AND direction = 'inbound'
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [chatSessionId],
  );
  return row?.body ?? undefined;
}

/**
 * Only the sender's own recent messages. A session is found by phone number, so it can outlive an account: erasure
 * under a legal hold keeps the messages, and the number's next account inherits the session. Nothing older than the
 * account, or than the retention window, is read.
 */
/**
 * True when nothing is waiting on this person: no workflow step, no shown choice and no wording that names earlier work.
 * The assistant answers only then, so it can never swallow a reply a handler is expecting.
 */
function leavesWorkflowsAlone(session: ChatSessionRecord | undefined, body: string | undefined, now: string): boolean {
  if (parseBuyerProductReference(body) || parseBuyerGoalTerminalRequest(body) || parseBuyerWorkflowReference(body) || parseSellerWorkflowReference(body)
    || isSellerAttentionRequest(body) || isCommerceDisabledRequest({ body, routeIntent: "unknown", hasCommercePayload: false })) return false;
  if (!session) return true;
  const metadata = activeConversationMetadata(readChatMetadata(session), session.lastMessageAt, now);
  const waiting = [metadata.sellerRegistration, metadata.productCreation, metadata.sellerOrders, metadata.sellerCustomers, metadata.buyerReturn]
    .some((workflow) => workflow && !["completed", "submitted"].includes(workflow.step));
  // A finished purchase keeps its recommendations on record; they are no longer a choice on screen.
  const shown = !["ordered", "paid"].includes(metadata.buyerDiscovery?.step ?? "")
    && (metadata.buyerDiscovery?.recommendations?.length || metadata.buyerDiscovery?.externalRecommendations?.length);
  return !waiting && !shown && (BUYER_BROWSE_IDLE_STATES.has(session.state) || isInactiveConversation(session.lastMessageAt, now));
}

/** Runs one assistant turn with the tools this chat is allowed, bound to the person who sent the message. */
async function answerWithAssistant(db: AppDatabase, assist: AssistantTurnRunner, turn: {
  event: { eventId: string; body?: string; fromPhoneNumber: string; channelRoute?: Parameters<typeof findOrCreateWhatsAppUser>[4] };
  commerceEnabled: boolean;
  now: string;
  chatSessionId?: string;
  webLookupProvider?: WebLookupProvider;
  image?: AssistantTurnInput["image"];
  replyPreferences?: AssistantTurnInput["replyPreferences"];
}): Promise<AssistantTurnResult | undefined> {
  const message = turn.event.body?.trim() ?? "";
  if ((!message && !turn.image) || message.length > 1_000) return undefined;
  // A first message may need a search. Bind every read to its owner.
  const owner = await findOrCreateWhatsAppUser(db, turn.event.fromPhoneNumber, "assistant", turn.now, turn.event.channelRoute);
  const identity = await db.queryOne<{ identity_state: string }>("SELECT identity_state FROM users WHERE id = $1", [owner.id]);
  if (identity?.identity_state !== "active") return undefined;
  const history = turn.chatSessionId
    ? await readConversationHistory(db, turn.chatSessionId, turn.event.fromPhoneNumber, turn.now).catch(() => undefined)
    : undefined;
  const provider = turn.webLookupProvider;
  let searches = 0;
  const tools: AssistantTool[] = [
    ...(provider ? [{
      name: "web_search" as const,
      web: true,
      description: "Search the public web. Returns page titles, short extracts and links.",
      argument: { name: "query", description: "What to search for, without names, phone numbers or other personal details." },
      async run(query: string) {
        searches += 1;
        const found = await provider.lookup({
          query, participantUserId: owner.id, messageEventId: `${turn.event.eventId}:${searches}`, now: turn.now,
          ...(turn.chatSessionId ? { chatSessionId: turn.chatSessionId } : {}),
        });
        if (found.status !== "ok") return { output: { error: `Web search is unavailable (${found.reason}).` } };
        const sources = found.sources.filter(({ sourceUrl }) => /^https:\/\/\S+$/.test(sourceUrl)).slice(0, 3);
        return { output: { results: sources.map(({ sourceUrl, title, snippet }) => ({ url: sourceUrl, title, extract: snippet })) }, urls: sources.map(({ sourceUrl }) => sourceUrl) };
      },
    }] : []),
    ...(turn.commerceEnabled ? [{
      name: "search_neo_catalogue" as const,
      description: "Search products listed for sale on Neo right now.",
      argument: { name: "query", description: "Product name or category." },
      async run(query: string) {
        const found = query ? await searchPublishedProducts(db, query, 5, turn.now) : [];
        return { output: { products: found.map((item) => ({ title: item.product.title, variant: item.variant.name, price: formatNaira(item.variant.price), shop: item.storeName, inStock: item.availableForSale })) } };
      },
    }, {
      name: "list_my_orders" as const,
      private: true,
      description: "This person's own most recent Neo orders.",
      async run() {
        const orders = await listBuyerOrders(db, owner.id, 5);
        return { output: { orders: orders.map((order) => ({ number: order.orderNumber, shop: order.merchantName, items: order.itemTitles, total: formatNaira(order.total), status: order.status, payment: order.paymentStatus, delivery: order.shipmentStatus, placed: order.createdAt })) } };
      },
    }] : []),
  ];
  const answer = await assist({ message, history, tools, now: turn.now, ...(turn.image ? { image: turn.image } : {}), ...(turn.replyPreferences ? { replyPreferences: turn.replyPreferences } : {}) });
  return answer && claimsFollowUp(answer.reply) ? { ...answer, reply: UNSAVED_FOLLOW_UP, sourceUrls: [] } : answer;
}

/** The person asked about a shop that is not Neo, so Neo's own catalogue is not what they want. */
const OUTSIDE_SHOP_PATTERN = /\b(?:jumia|konga|jiji|temu|aliexpress|amazon|shein)\b/i;

const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

/** Undefined when the photo cannot be read; the ordinary reply then answers the message. */
async function downloadPhoto(provider: Pick<WhatsAppProvider, "downloadMedia">, media: NonNullable<WhatsAppInboundWebhookEvent["media"]>): Promise<AssistantTurnInput["image"]> {
  const file = await provider.downloadMedia?.(media, { maxBytes: 5_000_000 }).catch(() => undefined);
  return file && PHOTO_TYPES.has(file.contentType) ? { contentType: file.contentType, data: file.data } : undefined;
}

/** How people say what to call them. A question such as "what is my name?" matches none of these. */
const NAME_STATEMENTS = ["my name is ", "my name's ", "my name’s ", "my name na ", "call me ", "i am called ", "i'm called ", "i’m called "];
// "call me Ada" is a name; "call me tomorrow" and "can the rider call me when he arrives" are not.
const NAME_STATEMENT = /\bmy name(?: is|'s|’s| na) |\bi(?: am|'m|’m) called |\bcall me (?!(?:back|later|now|today|tonight|tomorrow|please|pls|asap|when|if|on|at|in|by|before|after|again|once|instead)\b)\p{L}+(?: \p{L}+)?[.!]*$/iu;

async function readConversationHistory(db: AppDatabase, chatSessionId: string, phoneNumber: string, now: string): Promise<ConversationHistory | undefined> {
  const owner = await db.queryOne<{ created_at: string }>(
    `SELECT users.created_at FROM chat_sessions JOIN users ON users.id = chat_sessions.user_id
     WHERE chat_sessions.id = $1 AND users.phone_number = $2 AND users.identity_state = 'active'`,
    [chatSessionId, phoneNumber],
  );
  if (!owner) return undefined;
  // Messages kept from before this account, such as under a legal hold, belong to nobody now. An account is stamped with the time
  // of its first message, so nothing older is its own. Accounts stamped before this rule came a moment later, and that one message of theirs is not read.
  const since = new Date(Math.max(Date.parse(owner.created_at), Date.parse(now) - CONVERSATION_HISTORY_MAX_AGE_MS)).toISOString();
  // History goes to a model, so a withheld message is left out together with Neo's reply to it. A reply carries its message's
  // timestamp and a later id, so it belongs to the last message before it even when two turns share a millisecond.
  const withheld = [WITHHELD_MESSAGE, WITHHELD_IDENTITY_MESSAGE];
  const notWithheld = `COALESCE((SELECT said.body FROM message_events said WHERE said.chat_session_id = message_events.chat_session_id
         AND said.created_at = message_events.created_at AND said.direction = 'inbound' AND said.id <= message_events.id
         ORDER BY said.id DESC LIMIT 1), '') <> ALL($3::text[])`;
  const [first, latest, named] = await Promise.all([
    db.queryOne<{ body: string }>(
      `SELECT body FROM message_events
       WHERE chat_session_id = $1 AND created_at >= $2 AND direction = 'inbound' AND body IS NOT NULL AND ${notWithheld}
       ORDER BY created_at ASC, id ASC LIMIT 1`,
      [chatSessionId, since, withheld],
    ),
    db.query<{ direction: string; body: string }>(
      `SELECT direction, body FROM message_events
       WHERE chat_session_id = $1 AND created_at >= $2 AND body IS NOT NULL AND ${notWithheld}
       ORDER BY created_at DESC, id DESC LIMIT 30`,
      [chatSessionId, since, withheld],
    ),
    db.query<{ body: string }>(
      `SELECT body FROM message_events
       WHERE chat_session_id = $1 AND created_at >= $2 AND direction = 'inbound'
         AND (${NAME_STATEMENTS.map((_, index) => `lower(body) LIKE $${index + 3}`).join(" OR ")})
       ORDER BY created_at DESC, id DESC LIMIT 20`,
      [chatSessionId, since, ...NAME_STATEMENTS.map((phrase) => `%${phrase}%`)],
    ),
  ]);
  if (!latest.length) return undefined;
  const names = named.map((row) => row.body).filter((body) => NAME_STATEMENT.test(body.trim())).slice(0, 3).reverse();
  return {
    firstMessage: first?.body,
    ...(names.length ? { aboutThemselves: names } : {}),
    recent: latest.reverse().map((row) => ({ from: row.direction === "inbound" ? "person" as const : "neo" as const, text: row.body })),
  };
}

function conversationSessionForPlanning(
  session: ChatSessionRecord,
  now: string,
): NonNullable<ConversationPlannerInput["session"]> {
  if (isInactiveConversation(session.lastMessageAt, now)) {
    return {
      roleContext: "unknown",
      currentIntent: "unknown",
      state: "identified",
      metadata: metadataForPlanning(resetEphemeralConversationMetadata(readChatMetadata(session))),
    };
  }

  return {
    roleContext: session.roleContext,
    currentIntent: session.currentIntent,
    state: session.state,
    metadata: metadataForPlanning(readChatMetadata(session)),
  };
}

function activeConversationMetadata(metadata: ChatMetadata, lastMessageAt: string, now: string): ChatMetadata {
  return isInactiveConversation(lastMessageAt, now) ? resetEphemeralConversationMetadata(metadata) : metadata;
}

function isInactiveConversation(lastMessageAt: string, now: string): boolean {
  const last = Date.parse(lastMessageAt);
  const current = Date.parse(now);
  return Number.isFinite(last) && Number.isFinite(current) && current - last > ACTIVE_CONVERSATION_TTL_MS;
}

/** What the planner may see of the stored chat: never which photo the person sent. */
function rememberedTurns(metadata: ChatMetadata, now: string) {
  const turns = metadata.plannerTurns;
  return turns && Date.parse(now) - Date.parse(turns.at) < PLANNER_TURNS_KEPT_MS ? turns : undefined;
}

function metadataForPlanning(metadata: ChatMetadata): ChatMetadata {
  // Record pointers and Native's memory never reach a planner's session input or a replay record.
  const { pendingItemPhoto, turnContinuity, plannerTurns, ...rest } = withoutBoundChoiceState(metadata);
  return rest;
}

function resetEphemeralConversationMetadata(metadata: ChatMetadata): ChatMetadata {
  return {
    sellerRegistration: metadata.sellerRegistration?.step === "completed" ? metadata.sellerRegistration : undefined,
    productCreation: metadata.productCreation?.step === "completed" ? metadata.productCreation : undefined,
    sellerOrders: metadata.sellerOrders?.step === "completed" ? metadata.sellerOrders : undefined,
    sellerCustomers: metadata.sellerCustomers?.step === "completed" ? metadata.sellerCustomers : undefined,
    buyerDiscovery: metadata.buyerDiscovery && ["ordered", "paid"].includes(metadata.buyerDiscovery.step) ? metadata.buyerDiscovery : undefined,
    presentation: metadata.presentation,
    commerceState: metadata.commerceState,
    // Pointers with their own expiry: a pause in the chat does not end “that one”.
    turnContinuity: metadata.turnContinuity,
    plannerTurns: metadata.plannerTurns,
  };
}

function hasActiveGreetingWorkflow(session: ChatSessionRecord, metadata: ChatMetadata): boolean {
  if (session.automationStatus === "paused") return true;
  if (session.state === "buyer_order_payment_pending") return true;
  if (metadata.sellerRegistration && metadata.sellerRegistration.step !== "completed") return true;
  if (metadata.productCreation && metadata.productCreation.step !== "completed") return true;
  if (session.currentIntent === "seller_orders" && metadata.sellerOrders) return true;
  if (metadata.sellerOrders && metadata.sellerOrders.step !== "completed") return true;
  if (metadata.sellerCustomers && metadata.sellerCustomers.step !== "completed") return true;
  if (session.currentIntent === "seller_payouts") return true;
  if (metadata.buyerReturn && metadata.buyerReturn.step !== "submitted") return true;
  if (metadata.buyerDiscovery && !["ordered", "paid"].includes(metadata.buyerDiscovery.step)) return true;
  return false;
}

function buyerReturnLaterRecapMessage(session: ChatSessionRecord, metadata: ChatMetadata, opener: string): WhatsAppOutboundMessageContent {
  const discovery = metadata.buyerDiscovery;
  const selectedTitle = discovery?.recommendations?.find((item) => item.variantId === discovery.selectedVariantId)?.title;
  const body = session.state === "buyer_order_payment_pending" && discovery?.orderNumber
    ? `${opener} ${selectedTitle ?? "Your order"} is awaiting payment.`
    : discovery?.query
      ? `${opener} You were looking for ${discovery.query}. Current results will be refreshed before you continue.`
      : `${opener} Your unfinished shopping task is still available and will be refreshed before you continue.`;
  return interactiveButtons(body, [
    { id: "Continue current task", title: "Continue" },
    { id: "Cancel this task", title: "Cancel this task" },
  ]);
}

const HOME_PURPOSES = ["start_home", "resume_home", "leave_home", "change_home", "stop_home", "request_home_alert"] as const;
/** A message with one of these words may be about a home someone wants to rent, or about curtains. Only the planner tells them apart. */
const MENTIONS_HOME = /\b(?:apartments?|flats?|houses?|homes?|rentals?|rent|duplex(?:es)?|bungalows?|studios?|bed(?:room)?s?|self[- ]?con(?:tain(?:ed)?)?|mini[- ]?flats?)\b/i;
/** What the plan wants done about a home, when it is that and nothing else. With no home open there is none to change or stop. */
function homePurpose(plan: ConversationPlan, openItems: ConversationPlannerInput["openItems"]) {
  const purpose = HOME_PURPOSES.find(value => value === plan.purpose);
  if (!purpose || plan.intent === "privacy_request" || isValidatedHumanSupportEscalationPlan(plan)) return;
  if ((purpose === "change_home" || purpose === "stop_home") && !openItems?.length) return;
  return wantsHome(plan) || choosesOnlyPurpose(plan) ? purpose : undefined;
}

/** Words about a home they want stay that, also when the plan asks for more: Neo shows the home and says that it left the rest out. */
function wantsHome(plan: ConversationPlan) {
  return plan.purpose === "start_home" || plan.purpose === "change_home" ? plan.purpose : undefined;
}
/** The planner may also note a home's details as buyer details. */
const HOME_DETAIL_PATHS = new Set<ConversationStatePath>(["buyer.location", "buyer.size", "buyer.maximumPriceNaira", "unresolvedQuestions"]);

/** What the plan says about a home: which open one it means, what they want, and in `others` anything Neo cannot use there. */
function homeWanted(plan: ConversationPlan) {
  const { location: area, size: kind, maximumPriceNaira, minimumPriceNaira, otherWishes, saveHome, deliveryTiming, productQuery } = plan.extractedEntities ?? {};
  // A product that is a kind of home, such as “furnished one bedroom flat in Yaba”, is the home itself. “Curtains for my flat” are not.
  const besides = (product: unknown) => typeof product === "string" && !!product.trim()
    && !/(?:\b(?:flat|apartment|studio|duplex|bungalow|house|home|accommodation|self[- ]?con(?:tain(?:ed)?)?)|bedroom)s?$/i.test(product.trim().replace(/\s+(?:in|around|near|close|at|for|to|with)\s.*$/i, ""));
  const others = otherWishes?.trim() || deliveryTiming?.trim() || besides(productQuery) || (minimumPriceNaira && minimumPriceNaira !== maximumPriceNaira)
    || plan.semanticDelta || plan.requiredTools?.length || plan.intents?.some(intent => intent.type !== "unknown" && intent.type !== "general_conversation")
    || plan.proposedStateChanges?.some(change => change.path === "buyer.productQuery" ? besides(change.value) : !HOME_DETAIL_PATHS.has(change.path)) ? "more" : undefined;
  return { item: plan.openItem, area, kind, others, save: saveHome, rent: maximumPriceNaira && maximumPriceNaira * 100 };
}

/** The plan names a purpose and asks for nothing else: no task, tool, change, choice or question. */
function choosesOnlyPurpose(plan: ConversationPlan): boolean {
  // Neo answers this one with its own question, so the planner may also say that something is missing or needs a yes.
  const asksAnyway = plan.purpose === "stop_home";
  return plan.intent === "unknown" && !plan.semanticDelta && !plan.requiredTools?.length
    && !plan.intents?.some(intent => intent.type !== "unknown" && intent.type !== "general_conversation")
    && (!plan.conversationalAct || plan.conversationalAct === "none" || plan.conversationalAct === "chat"
      || ((plan.purpose === "leave_home" || plan.purpose === "stop_home") && plan.conversationalAct === "closing"))
    && (asksAnyway || plan.defaultedClarification || (!plan.needsClarification && !plan.clarificationQuestion?.trim()))
    && (asksAnyway || (!plan.missingInformation?.length && !plan.requiresConfirmation)) && !plan.confirmationProvided
    && !plan.proposedStateChanges?.some(change => !asksAnyway || !HOME_DETAIL_PATHS.has(change.path))
    && plan.action === "none" && plan.selectionIndex === 0;
}

function isReturnLaterContinueRequest(body: string | undefined): boolean {
  return body?.trim().toLowerCase() === "continue current task";
}

function isReturnLaterCancelRequest(body: string | undefined): boolean {
  const normalized = body?.trim().toLowerCase();
  return normalized === "cancel this task" || normalized === "close this task";
}

function isReturnLaterCloseRequest(body: string | undefined): boolean {
  return body?.trim().toLowerCase() === "close this task";
}

type PreparedGreeting = GreetingReply & { firstContact: boolean; activeWorkflow: boolean };
type PreparedConversationalReply = ConversationalReply & { kind: ConversationalReplyContext["kind"]; knownHelpPhrase: boolean; alongsideTask?: boolean };

/**
 * A turn is conversation only when nothing else is going on: no greeting, support hold, late event or structured
 * payload, and the planner left it outside every task. A short known help phrasing keeps working without the model.
 */
function commerceDisabledReply(capabilities: readonly NeoCapability[]): string {
  const live = capabilities.map((capability) => `• ${capability.summary}`);
  if (!live.length) {
    return "Shopping and selling on Neo aren’t available in this WhatsApp chat right now.";
  }
  return [
    "Shopping and selling on Neo aren’t available in this WhatsApp chat right now. Here’s what I can help you with instead:",
    ...live,
  ].join("\n");
}

const COMMERCE_DISABLED_INTENTS = new Set<ChatIntent>([
  "buyer_discovery",
  "order_tracking",
  "seller_registration",
  "product_creation",
  "seller_orders",
  "seller_payouts",
  "seller_customers",
]);

function isCommerceDisabledRequest(input: { body: string | undefined; routeIntent: ChatIntent; hasCommercePayload: boolean }): boolean {
  if (input.hasCommercePayload || COMMERCE_DISABLED_INTENTS.has(input.routeIntent)) return true;
  const text = input.body?.trim() ?? "";
  if (!text) return false;
  return isExplicitCategoryBrowseRequest(text)
    || isSellerEntryRequest(text)
    || isSellerHandoffRequest(text)
    || isSellerVerificationCommand(text)
    || isSellerStatusCommand(text)
    || isBuyerOrderHistoryRequest(text)
    || isBuyerReorderRequest(text)
    || Boolean(buyerOrderRemedyRequest(text))
    || Boolean(selectedBuyerCategory(text))
    || /\b(?:shop\s+on\s+neo|open\s+a\s+shop|add\s+(?:a\s+)?product|my\s+cart|check\s*out|my\s+payouts?|track\s+my\s+order|buy\s+from\s+neo|neo\s+(?:shop|store|catalog(?:ue)?))\b/i.test(text);
}

function conversationalReplyKind(input: { body: string | undefined; plan: ConversationPlan; awaitingStepAnswer: boolean; typedText: boolean; excluded: boolean }): { kind: ConversationalReplyContext["kind"]; knownHelpPhrase: boolean; alongsideTask?: boolean } | undefined {
  if (input.excluded) return undefined;
  if (isGeneralHelpRequest(input.body)) return { kind: "about_neo", knownHelpPhrase: true };
  // A button press is always a choice inside a workflow, never conversation.
  if (!input.typedText) return undefined;
  // "Let's buy food. Have you been integrated with Chowdeck?": the search runs, and the question gets its own answer.
  if (input.plan.intent === "buyer_discovery" && (input.plan.conversationalAct === "about_neo" || input.plan.conversationalAct === "chat")
    && input.plan.action === "none" && input.plan.selectionIndex === 0 && !input.awaitingStepAnswer) {
    return { kind: input.plan.conversationalAct, knownHelpPhrase: false, alongsideTask: true };
  }
  if (input.plan.intent !== "unknown") return undefined;
  // A message the planner already bound to an action ("I have paid") or a numbered choice is never conversation.
  if (input.plan.action !== "none" || input.plan.selectionIndex > 0) return undefined;
  // While a step waits for a typed answer (an address, a detail, a confirmation), the workflow reads the message, not small talk.
  if (!input.awaitingStepAnswer && asksAboutWebAccess(input.body ?? "")) return { kind: "about_neo", knownHelpPhrase: false };
  if (input.plan.conversationalAct === "chat" && input.awaitingStepAnswer) return undefined;
  return input.plan.conversationalAct === "about_neo" || input.plan.conversationalAct === "chat" || input.plan.conversationalAct === "closing"
    ? { kind: input.plan.conversationalAct, knownHelpPhrase: false }
    : undefined;
}

async function prepareConversationalReply(
  planner: Pick<ConversationPlanner, "converse" | "checkReply">,
  input: ConversationalReplyContext,
  knownHelpPhrase: boolean,
): Promise<PreparedConversationalReply> {
  return { ...await composeConversationalReply(planner.converse, input, planner.checkReply), kind: input.kind, knownHelpPhrase, ...(input.alongsideTask ? { alongsideTask: true } : {}) };
}

async function prepareModelGreeting(
  writer: NonNullable<ConversationPlanner["greet"]>,
  input: { body: string; now: string; firstContact: boolean; activeWorkflow: boolean },
): Promise<PreparedGreeting> {
  const reply = await composeGreetingReply(writer, { ...input, sequence: 1 });
  return { ...reply, firstContact: input.firstContact, activeWorkflow: input.activeWorkflow };
}

/** Uses the model-written greeting when the activity state it was written for still holds inside the transaction; otherwise a deterministic reply that mirrors the customer's greeting. */
export function greetingForTurn(
  prepared: PreparedGreeting | undefined,
  input: { body: string; now: string; sequence: number; firstContact: boolean; activeWorkflow: boolean },
): { body: string; sequence: number; source: "model" | "fallback" } {
  const reusable = prepared?.source === "model"
    && prepared.firstContact === input.firstContact
    && prepared.activeWorkflow === input.activeWorkflow;
  return { body: reusable ? prepared.body : fallbackGreeting(input), sequence: input.sequence, source: reusable ? "model" : "fallback" };
}

async function activeWorkflowGreetingMessage(
  db: AppDatabase,
  input: { session: ChatSessionRecord; user: UserRecord; metadata: ChatMetadata; prefix: string; appUrl?: string; now: string },
): Promise<WhatsAppOutboundMessageContent> {
  if (input.session.state === "buyer_order_confirmation_pending") {
    const action = await latestOpenPendingAction<PendingPlaceOrderPayload>(db, input.session.id, "place_order");
    if (action) return pendingOrderConfirmationMessage(action, input.prefix);
  }

  const draft = input.metadata.productCreation;
  if (draft?.pendingImageUrl) return productPhotoReviewMessage(input.prefix);
  if (draft?.step === "confirm" && draft.title && draft.category && draft.description
    && draft.price !== undefined && draft.stock !== undefined) {
    const completeDraft = {
      title: draft.title,
      category: draft.category,
      description: draft.description,
      price: draft.price,
      stock: draft.stock,
      imageUrl: draft.imageUrl,
      checkpointId: draft.checkpointId,
      step: draft.step,
      publishConfirmationFor: draft.publishConfirmationFor,
    };
    return hasBoundProductPublishConfirmation(completeDraft)
      ? productPublicationConfirmationMessage(requireProductCreationDraft(completeDraft), input.prefix)
      : productDraftConfirmationMessage(completeDraft, input.prefix);
  }

  if (input.metadata.sellerOrders && input.session.currentIntent === "seller_orders") {
    const merchant = await merchantForOwner(db, input.user.id);
    if (merchant && input.metadata.sellerOrders.selectedOrderId) {
      const order = await getOrder(db, input.metadata.sellerOrders.selectedOrderId);
      const acceptance = input.metadata.sellerOrders.acceptanceConfirmation;
      if (order.merchantId === merchant.id && acceptance
        && acceptance.orderId === order.id
        && acceptance.orderNumber === order.orderNumber
        && acceptance.expectedStatus === order.status
        && acceptance.pickupAddressId === merchant.pickupAddressId
        && nextSellerOrderAction(order, await latestPendingShipmentQuote(db, order.id))?.intent === "confirm_stock") {
        return await sellerOrderAcceptanceConfirmationMessage(db, merchant, order, acceptance.token, input.prefix);
      }
      const dispatch = input.metadata.sellerOrders.dispatchConfirmation;
      const quote = await latestPendingShipmentQuote(db, order.id);
      const bookingState = quote ? await shipmentBookingStateForQuote(db, quote.id) : undefined;
      if (order.merchantId === merchant.id && dispatch && quote
        && !bookingState
        && dispatch.orderId === order.id
        && dispatch.orderNumber === order.orderNumber
        && dispatch.expectedStatus === order.status
        && dispatch.quoteId === quote.id
        && dispatch.quoteUpdatedAt === quote.updatedAt
        && nextSellerOrderAction(order, quote)?.intent === "confirm_dispatch") {
        return await sellerOrderDispatchConfirmationMessage(db, order, quote, dispatch.token, input.prefix);
      }
      if (order.merchantId === merchant.id) {
        const reference = await resolveLatestSellerWorkflowReference(db, { chatSessionId: input.session.id, operation: "resume", now: input.now });
        if (reference?.status === "resolved") return await sellerReturnLaterRecapMessage(db, input, reference);
        return sellerOrderDetailMessage(db, merchant, order, input.prefix);
      }
    }
    if (merchant) {
      const reference = await resolveLatestSellerWorkflowReference(db, { chatSessionId: input.session.id, operation: "resume", now: input.now });
      if (reference?.status === "resolved") return await sellerReturnLaterRecapMessage(db, input, reference);
      const orders = await ordersForMerchant(db, merchant.id);
      return prependMessageBody(orders.length ? await sellerOrderListMessage(db, orders) : sellerOrdersEmptyMessage(), input.prefix);
    }
  }

  if (input.metadata.sellerCustomers?.step === "preview" && input.metadata.sellerCustomers.confirmation) {
    const merchant = await merchantForOwner(db, input.user.id);
    const customer = merchant && input.metadata.sellerCustomers.selectedBuyerId
      ? await sellerCustomerForMerchant(db, merchant.id, input.metadata.sellerCustomers.selectedBuyerId)
      : undefined;
    if (merchant && customer && customer.buyer.id === input.metadata.sellerCustomers.confirmation.buyerId) {
      const message = sellerFollowUpBody(merchant, customer, input.metadata.sellerCustomers.confirmation.template);
      const permission = await sellerFollowUpPermission(db, customer, input.metadata.sellerCustomers.confirmation.template);
      if (permission.allowed && createHash("sha256").update(message).digest("hex") === input.metadata.sellerCustomers.confirmation.messageDigest) {
        return sellerFollowUpPreviewMessage(customer, message, permission.reason, input.metadata.sellerCustomers.confirmation.token, input.prefix);
      }
    }
  }

  if (input.session.roleContext === "seller") {
    const reference = await resolveLatestSellerWorkflowReference(db, { chatSessionId: input.session.id, operation: "resume", now: input.now });
    if (reference?.status === "resolved") return await sellerReturnLaterRecapMessage(db, input, reference);
  }

  const discovery = input.metadata.buyerDiscovery;
  if (discovery?.step === "results") {
    if (discovery.recommendations?.length) return prependMessageBody(buyerRecommendationsMessage(discovery.recommendations, discovery.query ?? "these products"), input.prefix);
    if (discovery.query) return prependMessageBody(noStockRecoveryMessage(noInStockMatchMessage(discovery.query), await listedCatalogue(db, input.now)), input.prefix);
  }

  if (input.session.currentIntent === "product_creation") {
    return textInputPrompt(`${input.prefix}\n\nSend the product name, price, and stock to continue this draft.`);
  }
  if (input.session.roleContext === "seller") {
    return sellerActionMenuMessage(`${input.prefix}\n\nYour seller workflow is unchanged.`);
  }
  return buyerActionMenuMessage(`${input.prefix}\n\nNothing has changed.`);
}

async function sellerReturnLaterRecapMessage(
  db: AppDatabase,
  input: { session: ChatSessionRecord; user: UserRecord; metadata: ChatMetadata; appUrl?: string; now: string },
  reference: BoundedSellerWorkflowReferenceResolution,
): Promise<WhatsAppOutboundMessageContent> {
  const merchant = await merchantForOwner(db, input.user.id);
  if (!merchant) return sellerActionMenuMessage("Welcome back. Your previous seller task is no longer available, so I made no changes.");
  const store = await storeForMerchant(db, merchant.id);
  let task = "working in your seller workspace";
  let changedFact = "Your current seller details are still saved.";
  let path = "/seller";

  if (reference.request.workflow === "seller_registration") {
    task = `setting up ${store?.name ?? merchant.businessName}`;
    changedFact = `Identity verification is ${titleCase(merchant.verificationStatus)}.`;
  } else if (reference.request.workflow === "product_creation") {
    const checkpoint = reference.checkpointData?.productCreation as { title?: unknown; step?: unknown } | undefined;
    const title = typeof checkpoint?.title === "string" && checkpoint.title.trim() ? checkpoint.title.trim() : "your product draft";
    task = `reviewing ${title}`;
    changedFact = `The saved draft is at ${titleCase(typeof checkpoint?.step === "string" ? checkpoint.step : "details")} and has not been published by this recap.`;
    path = "/seller/catalogue";
  } else if (reference.request.workflow === "seller_orders") {
    path = "/seller/orders";
    if (reference.targetType === "seller_order" && reference.targetId) {
      try {
        const order = await getOrder(db, reference.targetId);
        if (order.merchantId === merchant.id) {
          task = `reviewing ${sellerOrderName(order)}`;
          changedFact = `It is now ${statusLabel(order.status)}.`;
          path = `/seller/orders/${encodeURIComponent(order.orderNumber)}`;
        }
      } catch {
        changedFact = "That exact order is no longer available; open the current order list to refresh it.";
      }
    }
  } else if (reference.request.workflow === "seller_customers") {
    path = "/seller/customers";
    if (reference.targetType === "seller_customer" && reference.targetId) {
      const customer = await sellerCustomerForMerchant(db, merchant.id, reference.targetId);
      if (customer) {
        task = `reviewing follow-up for ${customer.buyer.name ?? "a customer"}`;
        changedFact = `This customer is still in your shop history with ${customer.totalOrders} order(s).`;
      } else {
        changedFact = "That customer is no longer available in your seller-owned history.";
      }
    }
  } else if (reference.request.workflow === "seller_payouts") {
    task = "checking your payout";
    path = "/seller/payouts";
    const latest = (await payoutTransferAttemptsForOwner(db, "merchant", merchant.id))[0];
    const ledger = await merchantPayoutReadSnapshot(db, merchant.id);
    changedFact = latest
      ? latest.status === "processing" || latest.status === "reconciling"
        ? "We’re checking this payout. Don’t request it again."
        : latest.status === "paid"
          ? "Payout completed."
          : `Latest payout status: ${titleCase(latest.status === "queued" ? "submitted" : latest.status === "cancelled" ? "reversed" : latest.status)}.`
      : `You have ${formatSellerNaira(ledger.availableBalance)} available for payout and ${formatSellerNaira(ledger.heldBalance)} on hold.`;
    if (ledger.waitingReason) changedFact += ` ${ledger.waitingReason}`;
  }

  const link = trackingLink(input.appUrl, path);
  return interactiveButtons(`Welcome back. You were ${task}. ${changedFact}\n\nContinue here: ${link}`, [
    { id: "Continue current task", title: "Continue" },
    { id: "Close this task", title: "Close this task" },
  ]);
}

async function buyerCheckoutReturnLaterRecapMessage(
  db: AppDatabase,
  input: { session: ChatSessionRecord; prefix: string; now: string },
): Promise<WhatsAppOutboundMessageContent> {
  const action = await latestOpenPendingAction<PendingPlaceOrderPayload>(db, input.session.id, "place_order");
  if (!action) return buyerActionMenuMessage(`${input.prefix} That checkout is no longer available, so I made no changes.`);

  const store = await getStore(db, action.payload.storeId);
  const changes: string[] = [];
  const items = action.payload.items?.length
    ? action.payload.items
    : [{
        productVariantId: action.payload.productVariantId,
        productTitle: action.payload.productTitle,
        unitPrice: action.payload.priceVersion.unitPrice,
        availableForSale: action.payload.stockVersion.availableForSale,
      }];
  for (const item of items) {
    const variant = await getProductVariant(db, item.productVariantId);
    if (variant.price !== item.unitPrice) changes.push(`${item.productTitle} changed from ${formatNaira(item.unitPrice)} to ${formatNaira(variant.price)}.`);
    if (variant.availableForSale !== item.availableForSale) changes.push(`${item.productTitle} stock changed from ${item.availableForSale} to ${variant.availableForSale}.`);
  }
  if (Date.parse(action.payload.deliveryQuote.expiresAt) <= Date.parse(input.now)) changes.push("The delivery quote has expired and will need a fresh check before confirmation.");
  const changedFact = changes.length
    ? changes.join(" ")
    : "Price, stock, and the delivery quote still match your last review.";
  const body = `${input.prefix} You were reviewing an order from ${store.name}. ${changedFact}`;
  return interactiveButtons(body, [
    { id: "Continue current task", title: "Continue" },
    { id: "Cancel this task", title: "Cancel this task" },
  ]);
}

function prependMessageBody(message: WhatsAppOutboundMessageContent, prefix: string): WhatsAppOutboundMessageContent {
  if (typeof message === "string") return `${prefix}\n\n${message}`;
  const currentBody = optional(message.body) ?? (message.interactive ? optional(message.interactive.body) : undefined) ?? "";
  const body = currentBody ? `${prefix}\n\n${currentBody}` : prefix;
  return {
    ...message,
    body,
    ...(message.interactive ? { interactive: { ...message.interactive, body } } : {}),
  };
}

function sellerWorkflowDefaultState(workflow: SellerWorkflow): string {
  return {
    seller_registration: "seller_registration_intent",
    product_creation: "product_creation_collect_details",
    seller_payouts: "seller_payouts_summary",
    seller_orders: "seller_orders_list",
    seller_customers: "seller_customers_list",
  }[workflow];
}

function sellerWorkflowSubject(workflow: SellerWorkflow): string {
  return {
    seller_registration: "seller setup",
    product_creation: "product listing",
    seller_payouts: "seller payouts",
    seller_orders: "seller order work",
    seller_customers: "customer follow-up work",
  }[workflow];
}

function closeSellerWorkflowMetadata(metadata: ChatMetadata, workflow: SellerWorkflow, completed: boolean): ChatMetadata {
  if (workflow === "seller_registration") return { ...metadata, sellerRegistration: undefined };
  if (workflow === "product_creation") return { ...metadata, productCreation: undefined };
  if (workflow === "seller_orders") return { ...metadata, sellerOrders: completed ? { step: "completed" } : undefined };
  if (workflow === "seller_customers") return { ...metadata, sellerCustomers: completed ? { step: "completed" } : undefined };
  return metadata;
}

function sellerWorkflowCheckpointData(
  workflow: SellerWorkflow | undefined,
  metadata: ChatMetadata,
  merchant: MerchantRecord | undefined,
  store: StoreRecord | undefined,
): Record<string, unknown> | undefined {
  if (!workflow) return undefined;
  if (workflow === "seller_registration") {
    return { merchantId: merchant?.id, storeId: store?.id, verificationStatus: merchant?.verificationStatus };
  }
  if (workflow === "product_creation") {
    return { merchantId: merchant?.id, storeId: store?.id, productCreation: metadata.productCreation };
  }
  if (workflow === "seller_orders") return { merchantId: merchant?.id, sellerOrders: metadata.sellerOrders };
  if (workflow === "seller_customers") return { merchantId: merchant?.id, sellerCustomers: metadata.sellerCustomers };
  if (workflow === "seller_payouts") return { merchantId: merchant?.id };
  return {};
}

function sellerCustomersCheckpoint(data: Record<string, unknown> | undefined, targetBuyerId: string | undefined): SellerCustomersMetadata | undefined {
  const value = data?.sellerCustomers;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const checkpoint = value as Record<string, unknown>;
  if ((checkpoint.step !== "selected" && checkpoint.step !== "preview")
    || typeof checkpoint.selectedBuyerId !== "string"
    || checkpoint.selectedBuyerId !== targetBuyerId) return undefined;
  if (checkpoint.step === "selected") return { step: "selected", selectedBuyerId: checkpoint.selectedBuyerId };
  const valueConfirmation = checkpoint.confirmation;
  if (!valueConfirmation || typeof valueConfirmation !== "object" || Array.isArray(valueConfirmation)) return undefined;
  const confirmation = valueConfirmation as Record<string, unknown>;
  const template = confirmation.template;
  if (typeof confirmation.token !== "string" || !confirmation.token.trim()
    || confirmation.buyerId !== checkpoint.selectedBuyerId
    || (template !== "payment_reminder" && template !== "thank_you" && template !== "fresh_stock")
    || typeof confirmation.messageDigest !== "string" || !/^[0-9a-f]{64}$/.test(confirmation.messageDigest)) return undefined;
  return {
    step: "preview",
    selectedBuyerId: checkpoint.selectedBuyerId,
    lastTemplate: template,
    confirmation: {
      token: confirmation.token,
      buyerId: confirmation.buyerId as string,
      template,
      messageDigest: confirmation.messageDigest,
    },
  };
}

function sellerOrdersCheckpoint(data: Record<string, unknown> | undefined, targetOrderId: string | undefined): SellerOrdersMetadata | undefined {
  const value = data?.sellerOrders;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const checkpoint = value as Record<string, unknown>;
  if (checkpoint.step !== "selected" || typeof checkpoint.selectedOrderId !== "string" || checkpoint.selectedOrderId !== targetOrderId) return undefined;
  const confirmationValue = checkpoint.acceptanceConfirmation;
  const confirmation = confirmationValue && typeof confirmationValue === "object" && !Array.isArray(confirmationValue)
    ? confirmationValue as Record<string, unknown>
    : undefined;
  const acceptanceConfirmation = confirmation
    && typeof confirmation.token === "string" && confirmation.token.trim()
    && confirmation.orderId === checkpoint.selectedOrderId
    && typeof confirmation.orderNumber === "string"
    && confirmation.expectedStatus === "paid"
    && typeof confirmation.pickupAddressId === "string" && confirmation.pickupAddressId.trim()
      ? {
          token: confirmation.token,
          orderId: confirmation.orderId as string,
          orderNumber: confirmation.orderNumber,
          expectedStatus: "paid" as const,
          pickupAddressId: confirmation.pickupAddressId,
        }
      : undefined;
  const dispatchValue = checkpoint.dispatchConfirmation;
  const dispatch = dispatchValue && typeof dispatchValue === "object" && !Array.isArray(dispatchValue)
    ? dispatchValue as Record<string, unknown>
    : undefined;
  const dispatchConfirmation = dispatch
    && typeof dispatch.token === "string" && dispatch.token.trim()
    && dispatch.orderId === checkpoint.selectedOrderId
    && typeof dispatch.orderNumber === "string"
    && dispatch.expectedStatus === "ready_for_dispatch"
    && typeof dispatch.quoteId === "string" && dispatch.quoteId.trim()
    && typeof dispatch.quoteUpdatedAt === "string" && dispatch.quoteUpdatedAt.trim()
      ? {
          token: dispatch.token,
          orderId: dispatch.orderId as string,
          orderNumber: dispatch.orderNumber,
          expectedStatus: "ready_for_dispatch" as const,
          quoteId: dispatch.quoteId,
          quoteUpdatedAt: dispatch.quoteUpdatedAt,
        }
      : undefined;
  return {
    step: "selected",
    selectedOrderId: checkpoint.selectedOrderId,
    selectedOrderNumber: typeof checkpoint.selectedOrderNumber === "string" ? checkpoint.selectedOrderNumber : acceptanceConfirmation?.orderNumber ?? dispatchConfirmation?.orderNumber,
    ...(acceptanceConfirmation ? { acceptanceConfirmation } : {}),
    ...(dispatchConfirmation ? { dispatchConfirmation } : {}),
  };
}

function productCreationCheckpoint(data: Record<string, unknown> | undefined): ProductCreationMetadata | undefined {
  const value = data?.productCreation;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const draft = value as Record<string, unknown>;
  if (draft.step === "details") {
    return {
      step: "details",
      checkpointId: typeof draft.checkpointId === "string" ? draft.checkpointId : undefined,
      title: typeof draft.title === "string" ? draft.title : undefined,
      category: typeof draft.category === "string" ? draft.category : undefined,
      description: typeof draft.description === "string" ? draft.description : undefined,
      price: typeof draft.price === "number" && Number.isSafeInteger(draft.price) && draft.price >= 0 ? draft.price : undefined,
      stock: typeof draft.stock === "number" && Number.isSafeInteger(draft.stock) && draft.stock >= 0 ? draft.stock : undefined,
      imageUrl: typeof draft.imageUrl === "string" ? draft.imageUrl : undefined,
      pendingImageUrl: typeof draft.pendingImageUrl === "string" ? draft.pendingImageUrl : undefined,
    };
  }
  if (draft.step !== "confirm"
    || typeof draft.title !== "string"
    || typeof draft.category !== "string"
    || typeof draft.description !== "string"
    || typeof draft.price !== "number"
    || typeof draft.stock !== "number"
    || (draft.imageUrl !== undefined && typeof draft.imageUrl !== "string")
    || (draft.pendingImageUrl !== undefined && typeof draft.pendingImageUrl !== "string")) return undefined;
  return {
    step: "confirm",
    checkpointId: typeof draft.checkpointId === "string" ? draft.checkpointId : `resumed-product-draft:${draft.title}:${draft.price}:${draft.stock}`,
    publishConfirmationFor: typeof draft.publishConfirmationFor === "string" ? draft.publishConfirmationFor : undefined,
    title: draft.title,
    category: draft.category,
    description: draft.description,
    price: draft.price,
    stock: draft.stock,
    imageUrl: draft.imageUrl,
    pendingImageUrl: typeof draft.pendingImageUrl === "string" ? draft.pendingImageUrl : undefined,
  };
}

function retentionConversationPlan(
  plan: ConversationPlan,
  input: {
    intent: Extract<ChatIntent, "seller_orders" | "order_tracking">;
    roleContext: Extract<ChatRoleContext, "seller" | "buyer">;
    semanticIntent: Extract<ConversationIntentType, "seller_attention_reads" | "buyer_order_history_reads" | "buyer_reorder_action">;
    requiredTools: ConversationToolName[];
    responsePlan: string;
  },
): ConversationPlan {
  return {
    ...plan,
    intent: input.intent,
    roleContext: input.roleContext,
    confidence: 1,
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    intents: [{ type: input.semanticIntent, confidence: 1 }],
    extractedEntities: {},
    proposedStateChanges: [],
    requiredTools: input.requiredTools,
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: input.responsePlan,
  };
}

function isSellerAttentionRequest(body: string | undefined): boolean {
  return /^(?:(?:(?:show|view|open|check)(?: me)? )?(?:my )?attention(?: (?:centre|center|list|summary))?|what needs my attention)[.!?]*$/i.test(body?.trim() ?? "");
}

function failedMerchantSystemSellerReadPlan(request: MerchantSystemSellerReadRequest, code: string): ConversationReadPlanResult {
  const tool = request.kind === "inventory"
    ? "list_seller_catalogue" as const
    : request.kind === "low_stock"
      ? "get_seller_attention_summary" as const
      : "list_seller_orders" as const;
  return {
    plan: compileConversationToolPlan([tool]),
    results: [{ tool, status: "blocked", blocker: `merchant_system:${code}` }],
    executed: [],
    missing: [tool],
  };
}

function isBuyerOrderHistoryRequest(body: string | undefined): boolean {
  return /\b(?:my|recent|latest|past)\s+(?:orders|purchases)\b|\bmy\s+(?:latest|recent)\s+order\b|\b(?:order|purchase)\s+history\b|\bpost[- ]purchase\b|\b(?:items?|things?|products?)\s+(?:i(?:'ve| have)|we(?:'ve| have))\s+(?:bought|purchased|ordered)\b|\bwhat\s+(?:items?|things?|products?)\s+(?:have|did)\s+(?:i|we)\s+(?:buy|bought|purchase|purchased|order|ordered)\b|\bwhat\s+(?:have|did)\s+i\s+(?:buy|bought|purchase|purchased|order|ordered)\b|\bwhat\s+have\s+we\s+(?:bought|purchased|ordered)\b/i.test(body ?? "");
}

function isBuyerItemTrackingRequest(body: string | undefined): boolean {
  const value = body?.trim() ?? "";
  if (orderNumberFromTrackingRequest(value)) return false;
  const target = value.match(/\btrack\s+([\s\S]{1,80})$/i)?.[1]
    ?? value.match(/\bwhere(?:'s|\s+is)\s+my\s+([\s\S]{1,60})$/i)?.[1];
  const normalizedTarget = target?.replace(/^(?:my|the|this|that)\s+/i, "").replace(/[?.!]+$/, "").trim();
  return Boolean(normalizedTarget) && !/^(?:order|delivery|package)\b/i.test(normalizedTarget!);
}

function isBuyerReorderRequest(body: string | undefined): boolean {
  return /\b(?:reorder|order\s+again|buy\s+again|reorder\s+available\s+items|accept\s+current\s+prices|use\s+available\s+at\s+current\s+price)\b/i.test(body ?? "");
}

function savedIntentChoiceFromMessage(body: string | undefined): "notify" | "decline" | undefined {
  const value = body?.trim().toLowerCase();
  if (value === "notify me") return "notify";
  if (value === "no thanks") return "decline";
  return undefined;
}

function notificationControlFromMessage(body: string | undefined): "settings" | "turn_on_availability" | "turn_off_availability" | "turn_off_all" | undefined {
  const value = body?.trim().toLowerCase();
  if (value === "notification settings" || value === "notifications") return "settings";
  if (value === "turn on availability") return "turn_on_availability";
  if (value === "turn off availability") return "turn_off_availability";
  if (value === "turn off all") return "turn_off_all";
  return undefined;
}

async function buyerNotificationPreferencesMessage(db: AppDatabase, buyerId: string): Promise<WhatsAppOutboundMessageContent> {
  const purposes: NotificationPurpose[] = ["restock_alert", "saved_search_match"];
  const availabilityEnabled = (await Promise.all(purposes.map(async (purpose) => await notificationConsentForBuyer(db, buyerId, purpose))))
    .some((consent) => consent?.status === "granted");
  return interactiveButtons(
    `Choose which updates you want from Neo. You can change this at any time.\n\nAvailability updates: ${availabilityEnabled ? "On" : "Off"}\nQuiet hours: 8:00 PM–8:00 AM (Africa/Lagos)`,
    [
      availabilityEnabled
        ? { id: "Turn off availability", title: "Availability off" }
        : { id: "Turn on availability", title: "Availability on" },
      { id: "Turn off all", title: "Turn off all" },
    ],
  );
}

function reorderChoiceFromMessage(body: string | undefined): { excludeUnavailable: boolean; acceptCurrentPrices: boolean } {
  const value = body ?? "";
  return {
    excludeUnavailable: /\b(?:reorder\s+available\s+items|use\s+available)\b/i.test(value),
    acceptCurrentPrices: /\b(?:accept\s+current\s+prices|current\s+price)\b/i.test(value),
  };
}

function postPurchaseSupportRequestType(body: string | undefined): SupportCaseSubjectType | undefined {
  const value = body ?? "";
  if (inOrderOnOneLine(value, /\b(?:change|update)\b/i, /\baddress\b/i) || /\baddress\s+change\b/i.test(value)) return "change_address";
  if (inOrderOnOneLine(value, /\b(?:reschedule|change)\b/i, /\b(?:delivery|date|time|window)\b/i)) return "reschedule_delivery";
  if (inOrderOnOneLine(value, /\b(?:report|delivery|order)\b/i, /\b(?:delay|late|delayed)\b/i)) return "report_delay";
  if (inOrderOnOneLine(value, /\b(?:return|refund)\b/i, /\b(?:help|support|item|order)\b/i) || /\breturn\s+help\b/i.test(value)) return "return_help";
  return undefined;
}

function isReturnIssueMenuRequest(body: string | undefined): boolean {
  return /^(?:return help|return or refund)$/i.test(body?.trim() ?? "");
}

function isCancelReturnRequest(body: string | undefined): boolean {
  return /^cancel return$/i.test(body?.trim() ?? "");
}

function returnIssueChoiceFromMessage(body: string | undefined): DisputeType | undefined {
  const match = /^return issue:\s*(wrong_item|damaged|not_delivered|late_delivery|fake_product|missing_item|other)$/i.exec(body?.trim() ?? "");
  return match?.[1]?.toLowerCase() as DisputeType | undefined;
}

function supportAutomationStatus(supportCase: SupportCaseRecord): "active" | "paused" {
  return supportCase.automationScope === "conversation" ? "paused" : "active";
}

function supportExpectedHandling(
  supportCase: SupportCaseRecord,
): "support_review_in_parallel" | "subject_review_required" | "assigned_admin_resume_required" {
  return supportCase.automationScope === "conversation"
    ? "assigned_admin_resume_required"
    : supportCase.automationScope === "subject"
      ? "subject_review_required"
      : "support_review_in_parallel";
}

function selectBuyerOrderForPostPurchase(orders: BuyerOrderSummary[], preferredOrderId?: string, preferredOrderNumber?: string): BuyerOrderSummary | undefined {
  if (preferredOrderNumber) {
    const preferred = orders.find((order) => order.orderNumber === preferredOrderNumber);
    if (preferred) return preferred;
  }
  if (preferredOrderId) {
    const preferred = orders.find((order) => order.orderId === preferredOrderId);
    if (preferred) return preferred;
  }
  if (orders.length === 1) return orders[0];
  return orders[0] && orders[0].createdAt !== orders[1]?.createdAt ? orders[0] : undefined;
}

async function buyerOrderIdFromReorderRequest(db: AppDatabase, buyerId: string, body: string | undefined): Promise<string | undefined> {
  const reference = orderNumberFromTrackingRequest(body);
  if (!reference) return undefined;
  return (await db.queryOne<{ id: string }>("SELECT id FROM orders WHERE buyer_id = $1 AND order_number = $2", [buyerId, reference]))?.id;
}

const WHAT_CAN_YOU_DO = /^(?:(?:hi|hello|helo|hey)\s+neo\s+)?(?:what|wat)\s+(?:exactly\s+)?can\s+(?:you|u|neo)\s+do[!.?]*$/i;

function isGeneralHelpRequest(body: string | undefined): boolean {
  const value = body?.trim().replaceAll(/[’']/g, "'").replaceAll(/\s+/g, " ") ?? "";
  return isGreetingRequest(value) || [
    /^(?:help|menu|start(?:\s+over)?)[!.?]*$/i,
    /^what(?:'s|\s+is)\s+going\s+on[!.?]*$/i,
    WHAT_CAN_YOU_DO,
    /^what\s+(?:exactly\s+)?(?:do\s+you\s+offer|does\s+neo\s+do|is\s+neo|are\s+you\s+for|services\s+do\s+you\s+provide)[!.?]*$/i,
    /^(?:how\s+(?:can\s+neo\s+help\s+me|does\s+this\s+work)|who\s+are\s+you|why\s+should\s+i\s+use\s+neo)[!.?]*$/i,
    /^(?:can|could)\s+you\s+(?:briefly\s+)?explain\s+(?:what\s+neo\s+does|your\s+purpose)[!.?]*$/i,
    /^tell\s+me\s+what\s+(?:you\s+can\s+help\s+with|neo\s+does|you\s+handle)[!.?]*$/i,
    /^what\s+can\s+(?:this\s+(?:number|chat)|you)\s+help\s+(?:me\s+)?with[!.?]*$/i,
    /^(?:what\s+exactly\s+can\s+i\s+use\s+this\s+chat\s+for|is\s+this\s+for\s+buying\s+or\s+selling)[!.?]*$/i,
    /^(?:i\s+(?:do\s+not|don't)\s+understand\s+what\s+this\s+does|i\s+am\s+confused,?\s+what\s+am\s+i\s+supposed\s+to\s+do\s+here)[!.?]*$/i,
    /^(?:before\s+i\s+start,?\s+)?(?:please\s+)?tell\s+me\s+what\s+you\s+handle[!.?]*$/i,
    /^(?:abeg\s+)?wetin\s+this\s+thing\s+dey\s+do[!.?]*$/i,
    /^(?:please\s+)?explain\s+neo\s+to\s+me[!.?]*$/i,
    /^i\s+just\s+got\s+this\s+number,?\s+what\s+is\s+it\s+for[!.?]*$/i,
    /^what\s+(?:does\s+this\s+whatsapp\s+assistant|can\s+this\s+assistant|does\s+this\s+bot|do\s+you)\s+(?:handle|do)[!.?]*$/i,
    /^what\s+help\s+is\s+available\s+here[!.?]*$/i,
    /^can\s+this\s+help\s+(?:buyers|sellers)[!.?]*$/i,
    /^is\s+neo\s+(?:a\s+shop|for\s+business\s+owners)[!.?]*$/i,
    /^what\s+happens\s+in\s+this\s+chat[!.?]*$/i,
    /^give\s+me\s+the\s+short\s+version\s+of\s+what\s+neo\s+does[!.?]*$/i,
    /^how\s+(?:am\s+i\s+meant\s+to|do\s+people)\s+use\s+neo[!.?]*$/i,
    /^what\s+sort\s+of\s+things\s+can\s+i\s+ask\s+here[!.?]*$/i,
    /^before\s+we\s+continue,?\s+what\s+do\s+you\s+actually\s+do[!.?]*$/i,
    /^what\s+is\s+the\s+point\s+of\s+neo[!.?]*$/i,
    /^can\s+you\s+tell\s+me\s+how\s+neo\s+works[!.?]*$/i,
    /^i\s+am\s+new\s+here,?\s+explain\s+this[!.?]*$/i,
    /^does\s+neo\s+help\s+(?:with\s+shopping|me\s+sell)[!.?]*$/i,
    /^explain\s+what\s+i\s+can\s+do\s+on\s+this\s+number[!.?]*$/i,
    /^i\s+don't\s+get\s+this\s+chat,?\s+what\s+is\s+it\s+for[!.?]*$/i,
    /^what\s+can\s+i\s+use\s+neo\s+for[!.?]*$/i,
    /^(?:tell\s+me\s+about\s+neo|what\s+is\s+this\s+service|what\s+are\s+neo's\s+main\s+functions)[!.?]*$/i,
    /^can\s+you\s+introduce\s+yourself[!.?]*$/i,
    /^what\s+kind\s+of\s+assistant\s+are\s+you[!.?]*$/i,
  ].some((pattern) => pattern.test(value));
}

// Forms of address people add to a greeting ("Good morning ma", "Hello boss").
const GREETING_ADDRESS = "(?:[\\s,]+(?:o|there|neo|sir|ma|madam|ma'am|boss|bro|sis|dear|all|everyone|guys|fam|chief|oga))*";
const GREETING_PART = [
  `(?:hi+|hello+|helo+|hey+|yo+|greetings)${GREETING_ADDRESS}`,
  `(?:(?:good\\s+)?(?:morning|afternoon|evening|night)|good\\s+day)${GREETING_ADDRESS}`,
  `(?:how\\s+(?:are\\s+(?:you|u)(?:\\s+doing)?|you\\s+dey|far|body)|how'?s\\s+it\\s+going|what'?s\\s+up|wass?up|sup)${GREETING_ADDRESS}`,
].join("|");

// An allow-list on purpose: only these greetings (up to three combined, e.g. "Hi Neo, good morning 👋") skip the planner, and only these reach the greeting model.
const GREETING_PATTERN = new RegExp(`^(?:${GREETING_PART})(?:[\\s,!.?]+(?:${GREETING_PART})){0,2}[!.?,]*$`, "i");
const GREETING_MAX_LENGTH = 160;

function isGreetingRequest(value: string): boolean {
  return value.length <= GREETING_MAX_LENGTH && GREETING_PATTERN.test(normalizeGreetingText(value));
}

function isExplicitIntentSwitch(currentIntent: string | undefined, nextIntent: ChatIntent, body: string | undefined): boolean {
  const current = chatIntentValue(currentIntent);
  if (!current || current === "unknown" || nextIntent === "unknown" || nextIntent === current) return false;

  const message = body?.trim() ?? "";
  return ({
    seller_registration: [[/\b(?:register|open|start|set\s*up|become|sign\s*up)\b/i, /\b(?:shop|store|business|seller|vendor|merchant)\b/i], [/\b(?:sell|selling)\b/i]],
    product_creation: [[/\b(?:add|list|upload|create|post|publish)\b/i, /\b(?:product|item|listing)\b/i]],
    buyer_discovery: [[/\b(?:buy|find|show|search|look\s+for|recommend|suggest|compare|shop\s+for)\b/i]],
    seller_payouts: [[/\b(?:payout|settlement|withdraw|bank\s+account)\b/i]],
    seller_orders: [[/\b(?:my\s+orders?|seller\s+orders?|fulfil|dispatch|send\s+pickup|mark\s+fulfilled)\b/i]],
    seller_customers: [[/\b(?:my\s+customers?|follow\s*up|reactivat|send\s+(?:a\s+)?reminder)\b/i]],
    order_tracking: [[/\b(?:track|where\s+is)\b/i, /\b(?:order|delivery|package)\b/i], [/\bNEO-\d{8}-[A-Z0-9]+\b/i]],
    privacy_request: [[/\b(?:delete|erase|remove)\b/i, /\b(?:data|account|information)\b/i]],
  } satisfies Record<Exclude<ChatIntent, "unknown">, RegExp[][]>)[nextIntent].some((patterns) => inOrder(message, ...patterns));
}

function isActiveSellerRegistration(metadata: ChatMetadata): boolean {
  return Boolean(metadata.sellerRegistration && metadata.sellerRegistration.step !== "completed");
}

function isSellerVerificationCommand(body: string | undefined): boolean {
  return /^(?:(?:please |can you |could you )?verify (?:(?:my |our )?(?:shop|store|business)|seller)|start verification)[.!?]*$/i.test(body?.trim() ?? "");
}

function isSellerStatusCommand(body: string | undefined): boolean {
  return /^(?:(?:check|show|view|see|what(?:'s|’s| is)) )?(?:my |our )?(?:shop|store|seller|business) (?:verification )?status[.!?]*$/i.test(body?.trim() ?? "");
}

function isSellerHandoffRequest(body: string | undefined): boolean {
  const value = body?.trim() ?? "";
  return /^(?:add|review|update|change|set)(?: my)? (?:private )?(?:courier )?(?:handoff|pickup)(?: point| address)?$/i.test(value);
}

function isSellerCatalogueReadRequest(body: string | undefined): boolean {
  const value = body?.trim() ?? "";
  return /^(?:(?:show|view|see|check|review|list)(?: me)? )?my (?:catalogue|catalog|products?|listings?)[.!?]*$/i.test(value);
}

function sellerProductReadModeForTurn(input: {
  plan: ConversationPlan;
  body: string | undefined;
  workflowReference?: BoundedSellerWorkflowReferenceResolution;
}): "catalogue" | "draft" | undefined {
  if (input.workflowReference?.request.workflow === "product_creation") {
    return input.workflowReference.request.operation === "resume" ? "draft" : undefined;
  }
  return isSellerCatalogueReadRequest(input.body) || (input.plan.intent === "product_creation"
    && input.plan.intents?.some(({ type }) => type === "read_seller_products")) ? "catalogue" : undefined;
}

function hasSensitiveIdentityEvent(event: WhatsAppInboundWebhookEvent): boolean {
  return isSensitiveIdentityMessage(event.body) || containsSensitiveStructuredKey(event.flowResponse) || containsSensitiveStructuredKey(event.rawPayload);
}

function containsSensitiveStructuredKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsSensitiveStructuredKey);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => isSensitiveStructuredKey(key) || containsSensitiveStructuredKey(item));
}

function hasExplicitVerificationConsent(event: WhatsAppInboundWebhookEvent): boolean {
  if (isSellerVerificationCommand(event.body)) return true;
  const response = event.flowResponse ?? {};
  const value = response.consent ?? response.explicit_consent ?? response.confirmed ?? response.agree ?? response.accepted;
  return /^(?:true|yes|y|1|agree|agreed|accept|accepted|confirm|confirmed)$/i.test(String(value ?? "").trim());
}

function isActiveProductCreation(metadata: ChatMetadata): boolean {
  return Boolean(metadata.productCreation && metadata.productCreation.step !== "completed");
}

function isActiveSellerOrders(metadata: ChatMetadata): boolean {
  return metadata.sellerOrders?.step === "list" || metadata.sellerOrders?.step === "selected";
}

// Older sessions retained a seller role after an unsuccessful lookup. A refusal is not a pending step.
function recoverDeniedSellerRead(session: ChatSessionRecord): ChatSessionRecord {
  return isDeniedSellerRead(session.state) || (session.currentIntent === "seller_customers" && !isActiveSellerCustomers(readChatMetadata(session)))
    ? { ...session, state: "identified", roleContext: "unknown", currentIntent: "unknown" }
    : session;
}

function isDeniedSellerRead(state: string): boolean {
  return ["seller_customers_access_denied", "seller_orders_access_denied", "seller_payouts_access_denied"].includes(state);
}

/**
 * Shop work left in the chat of someone who owns no shop: an old sign-up step, a refused lookup or a wrong guess. It must not
 * shape their next message. A bare answer still reaches the old step once, so they are told why it ended.
 */
function withoutShopWork(session: ChatSessionRecord, body: string | undefined): ChatSessionRecord {
  const stored = readChatMetadata(session);
  const { sellerRegistration, productCreation, sellerOrders, sellerCustomers, ...metadata } = stored;
  const unfinished = isActiveSellerRegistration(stored) || isActiveProductCreation(stored);
  if (unfinished && /^(?:yes|yeah|yep|ok|okay|no|nope|cancel|confirm|continue|done)[\s.!]*$/i.test(body?.trim() ?? "")) return session;
  const shopIntent = SELLER_INTENTS.has(chatIntentValue(session.currentIntent) ?? "unknown") || isDeniedSellerRead(session.state);
  if (!shopIntent && session.roleContext !== "seller" && !sellerRegistration && !productCreation && !sellerOrders && !sellerCustomers) return session;
  return {
    ...session, metadata,
    ...(session.roleContext === "seller" ? { roleContext: "unknown" as const } : {}),
    ...(shopIntent ? { currentIntent: "unknown", state: "identified" } : {}),
  };
}

/** The shop commands Neo's own buttons and help use. */
function shopCommandIntent(body: string | undefined): "seller_customers" | "seller_payouts" | "seller_orders" | undefined {
  const text = body?.trim().replace(/[.!?]+$/, "") ?? "";
  if (/^(?:view|other) orders$/i.test(text)) return "seller_orders";
  const named = text.match(/^(?:show|view|list)(?: me)?(?: my)? (customers|payouts)$/i)?.[1]?.toLowerCase();
  return named === "customers" ? "seller_customers" : named === "payouts" ? "seller_payouts" : undefined;
}

/** What a plan must also say, besides the intent, before it opens a shop's records. */
const SHOP_READS = {
  seller_orders: { goals: ["seller_order_reads", "seller_order_fulfilment_action"], decisions: ["read_seller_orders", "seller_attention_reads", "seller_order_fulfilment_action"], tools: ["list_seller_orders", "get_seller_order", "get_seller_attention_summary",
    "seller_order_confirm_stock", "seller_order_mark_preparing", "seller_order_mark_ready", "seller_order_request_dispatch", "seller_order_confirm_dispatch", "seller_order_complete_order"] },
  seller_payouts: { goals: ["seller_payout_reads"], decisions: ["read_seller_payouts"], tools: ["get_seller_payout_summary"] },
  seller_customers: { goals: ["seller_customer_reads", "seller_customer_follow_up_action"], decisions: ["read_seller_customers", "seller_customer_follow_up_action"], tools: ["list_seller_customers", "get_seller_customer", "queue_seller_customer_follow_up"] },
  seller_registration: { goals: ["seller_workspace_status_reads"], decisions: ["read_seller_workspace_status"], tools: ["get_seller_workspace_status"] },
  product_creation: { goals: ["seller_product_reads"], decisions: ["read_seller_products"], tools: ["list_seller_catalogue", "get_seller_product_draft"] },
} satisfies Partial<Record<ChatIntent, { goals: string[]; decisions: ConversationIntentType[]; tools: ConversationToolName[] }>>;

/**
 * A single wrong label must not open a shop's records. The plan has to name the read as its goal, or as both its decision and
 * its tool, unless the message carries an order number, picks from that shop's list on screen or answers its open confirmation.
 * Wording is never the reason.
 * Setting up a shop and listing a product are actions, which the planner names by decision alone. Setup shows an owner their
 * shop's status, so for an owner it needs that decision too.
 */
function shopReadExplained(plan: ConversationPlan, body: string | undefined, session: ChatSessionRecord | undefined, ownsShop: boolean, now: string): boolean {
  const { intent } = plan;
  if (!Object.hasOwn(SHOP_READS, intent)) return true;
  const read: { goals: string[]; decisions: string[]; tools: string[] } = SHOP_READS[intent as keyof typeof SHOP_READS];
  const goal = plan.semanticDelta?.goal.type ?? "";
  const decided = (types: string[]) => Boolean(plan.intents?.some(({ type }) => types.includes(type)));
  if (read.goals.includes(goal) || (decided(read.decisions) && plan.requiredTools?.some((tool) => read.tools.includes(tool)))) return true;
  if (parseSellerWorkflowReference(body)?.workflow === intent) return true;
  const metadata = session && session.currentIntent === intent && !isInactiveConversation(session.lastMessageAt, now) ? readChatMetadata(session) : undefined;
  if (intent === "product_creation") return !decided(read.decisions);
  if (intent === "seller_registration") {
    return !ownsShop || Boolean(metadata && isActiveSellerRegistration(metadata))
      || (!decided(read.decisions) && decided(["seller_registration_action", "seller_protected_handoff_action"]));
  }
  if (intent === "seller_orders" && orderNumberFromTrackingRequest(body)) return true;
  if (!metadata) return false;
  const orders = intent === "seller_orders" ? metadata.sellerOrders : undefined;
  const customers = intent === "seller_customers" ? metadata.sellerCustomers : undefined;
  if (answersOpenConfirmation(body, orders, customers)) return true;
  const listed = (orders && isActiveSellerOrders(metadata)) || (customers && isActiveSellerCustomers(metadata));
  return Boolean(listed && (/^\d+$/.test(body?.trim() ?? "") || sellerOrderActionFromReply(body ?? "") || sellerFollowUpTemplateFromText(body)));
}

/** A tap on a confirmation's button, or that button's label typed out. A tap on an older copy still reaches the reply that says so. */
function answersOpenConfirmation(body: string | undefined, orders: SellerOrdersMetadata | undefined, customers: SellerCustomersMetadata | undefined): boolean {
  const answer = body?.trim() ?? "";
  const preview = customers?.step === "preview" ? customers.confirmation : undefined;
  const buttons = [
    ...(orders?.acceptanceConfirmation ? sellerOrderAcceptanceButtons(orders.acceptanceConfirmation.token) : []),
    ...(orders?.dispatchConfirmation ? sellerOrderDispatchButtons(orders.dispatchConfirmation.token) : []),
    ...(preview ? sellerFollowUpButtons(preview.token) : []),
  ];
  return buttons.length > 0 && (buttons.some(({ id, title }) => answer === id || answer.toLowerCase() === title.toLowerCase())
    || isSellerOrderAcceptanceActionPayload(answer) || isSellerOrderDispatchActionPayload(answer) || isSellerFollowUpActionPayload(answer));
}

function isActiveSellerCustomers(metadata: ChatMetadata): boolean {
  return metadata.sellerCustomers?.step === "list" || metadata.sellerCustomers?.step === "selected" || metadata.sellerCustomers?.step === "preview";
}

function sellerOrderReadModeForTurn(input: {
  plan: ConversationPlan;
  metadata: ChatMetadata;
  body: string | undefined;
  workflowReference?: BoundedSellerWorkflowReferenceResolution;
}): "list" | "detail" | undefined {
  if (input.workflowReference?.request.workflow === "seller_orders") {
    if (input.workflowReference.request.operation !== "resume") return undefined;
    if (input.workflowReference.status !== "resolved") return "detail";
    return input.workflowReference.targetType === "seller_order" || input.metadata.sellerOrders?.step === "selected" ? "detail" : "list";
  }
  const continuesSellerOrders = input.plan.intent === "seller_orders"
    || (input.plan.intent === "unknown" && isActiveSellerOrders(input.metadata));
  if (!continuesSellerOrders || sellerOrderActionFromReply(input.body ?? "") || isSellerOrderAcceptanceActionPayload(input.body) || isSellerOrderDispatchActionPayload(input.body)) return undefined;
  if (orderNumberFromTrackingRequest(input.body)) return "detail";
  if (isSellerOrderListRequest(input.body) || !input.metadata.sellerOrders) return "list";
  if (input.metadata.sellerOrders.step === "list" && optional(input.body)) return "detail";
  if (input.metadata.sellerOrders.step === "selected") return "detail";
  return "list";
}

function sellerOrderSelectedId(
  metadata: ChatMetadata,
  body: string | undefined,
  workflowReference?: BoundedSellerWorkflowReferenceResolution,
): string | undefined {
  if (workflowReference?.status === "resolved" && workflowReference.targetType === "seller_order") return workflowReference.targetId;
  if (metadata.sellerOrders?.step === "selected") return metadata.sellerOrders.selectedOrderId;
  const index = /^\d+$/.test(body?.trim() ?? "") ? Number(body?.trim()) - 1 : -1;
  return index >= 0 ? metadata.sellerOrders?.orderIds?.[index] : undefined;
}

function sellerCustomerReadModeForTurn(input: {
  plan: ConversationPlan;
  metadata: ChatMetadata;
  body: string | undefined;
  workflowReference?: BoundedSellerWorkflowReferenceResolution;
}): "list" | "detail" | undefined {
  if (input.workflowReference?.request.workflow === "seller_customers") {
    if (input.workflowReference.request.operation !== "resume") return undefined;
    if (input.workflowReference.status !== "resolved") return "detail";
    return input.workflowReference.targetType === "seller_customer" || input.metadata.sellerCustomers?.step === "selected" ? "detail" : "list";
  }
  const continues = input.plan.intent === "seller_customers"
    || (input.plan.intent === "unknown" && isActiveSellerCustomers(input.metadata));
  if (!continues || sellerFollowUpTemplateFromText(input.body) || isSellerFollowUpActionPayload(input.body)) return undefined;
  if (!input.metadata.sellerCustomers || optional(input.body) === "list" || inOrderOnOneLine(input.body ?? "", /\b(?:show|list|view)\b/i, /\bcustomers?\b/i)) return "list";
  if (input.metadata.sellerCustomers.step === "list" && optional(input.body)) return "detail";
  if (input.metadata.sellerCustomers.step === "selected" && !optional(input.body)) return "detail";
  if (input.metadata.sellerCustomers.step === "preview") return undefined;
  return "list";
}

function sellerFollowUpTemplateFromText(body: string | undefined): SellerFollowUpTemplate | undefined {
  const value = optional(body);
  return value === "payment_reminder" || value === "thank_you" || value === "fresh_stock" ? value : undefined;
}

function sellerCustomerSelectedId(
  metadata: ChatMetadata,
  body: string | undefined,
  workflowReference?: BoundedSellerWorkflowReferenceResolution,
): string | undefined {
  if (workflowReference?.status === "resolved" && workflowReference.targetType === "seller_customer") return workflowReference.targetId;
  if (metadata.sellerCustomers?.step === "selected") return metadata.sellerCustomers.selectedBuyerId;
  const index = /^\d+$/.test(body?.trim() ?? "") ? Number(body?.trim()) - 1 : -1;
  return index >= 0 ? metadata.sellerCustomers?.buyerIds?.[index] : undefined;
}

async function sellerCustomerListFacts(db: AppDatabase, merchant: MerchantRecord): Promise<SellerCustomerSummaryToolFact[]> {
  return (await sellerCustomersForMerchant(db, merchant.id)).slice(0, 5).map(sellerCustomerSummaryFact);
}

async function sellerCustomerDetailFact(
  db: AppDatabase,
  merchant: MerchantRecord,
  buyerId: string,
): Promise<Omit<SellerCustomerDetailToolFact, "authorization"> | undefined> {
  const customer = await sellerCustomerForMerchant(db, merchant.id, buyerId);
  if (!customer) return undefined;
  const latestOrder = customer.orders[0];
  return {
    ...sellerCustomerSummaryFact(customer),
    buyerPhoneNumber: customer.buyer.phoneNumber,
    confirmedOrders: customer.confirmedOrders,
    ...(latestOrder ? { latestOrder: { orderId: latestOrder.id, orderNumber: latestOrder.orderNumber, orderStatus: latestOrder.status } } : {}),
  };
}

function sellerCustomerSummaryFact(customer: SellerCustomerRecord): SellerCustomerSummaryToolFact {
  return {
    buyerId: customer.buyer.id,
    displayName: customer.buyer.name ?? customer.buyer.phoneNumber,
    totalOrders: customer.totalOrders,
    totalSpent: customer.totalSpent,
    unpaidOrders: customer.unpaidOrders,
    segments: customer.segments,
    lastOrderAt: customer.lastOrderAt,
  };
}

async function sellerOrderWorkListFacts(db: AppDatabase, merchant: MerchantRecord): Promise<SellerOrderSummaryToolFact[]> {
  const facts: SellerOrderSummaryToolFact[] = [];
  for (const order of await ordersForMerchant(db, merchant.id)) {
    const action = nextSellerOrderAction(order, await latestPendingShipmentQuote(db, order.id));
    if (!action) continue;
    facts.push({
      orderId: order.id,
      orderNumber: order.orderNumber,
      itemTitle: order.items[0]?.titleSnapshot ?? "Order item",
      total: order.total,
      currency: order.currency,
      orderStatus: order.status,
      nextAction: action.intent,
      nextActionLabel: action.label,
    });
    if (facts.length === 5) break;
  }
  return facts;
}

async function sellerOrderDetailFact(
  db: AppDatabase,
  merchant: MerchantRecord,
  order: OrderRecord,
): Promise<Omit<SellerOrderDetailToolFact, "authorization">> {
  if (order.merchantId !== merchant.id) throw new Error("Seller order detail requires merchant ownership.");
  const buyer = await getUser(db, order.buyerId);
  const payment = await paymentForOrder(db, order.id);
  const shipment = await shipmentForOrder(db, order.id);
  const quote = await latestPendingShipmentQuote(db, order.id);
  const action = nextSellerOrderAction(order, quote);
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    itemTitle: order.items[0]?.titleSnapshot ?? "Order item",
    total: order.total,
    currency: order.currency,
    orderStatus: order.status,
    buyerPhoneNumber: buyer.phoneNumber,
    paymentStatus: payment?.status,
    shipmentId: shipment?.id,
    shipmentStatus: shipment?.status,
    shipmentTrackingNumber: shipment?.trackingNumber,
    deliveryQuote: quote ? {
      fee: quote.fee,
      currency: quote.currency,
      promisedDeliveryWindow: quote.promisedDeliveryWindow,
      expiresAt: quote.expiresAt,
    } : undefined,
    nextAction: action?.intent,
    nextActionLabel: action?.label,
  };
}

function isActiveBuyerDiscovery(metadata: ChatMetadata): boolean {
  return metadata.buyerDiscovery?.step === "results"
    || metadata.buyerDiscovery?.step === "selected"
    || metadata.buyerDiscovery?.step === "address"
    || metadata.buyerDiscovery?.step === "confirm"
    || metadata.buyerDiscovery?.step === "ordered";
}

function isSellerOrderListRequest(answer: string | undefined): boolean {
  return /^(orders?|my orders|other orders|today'?s orders|orders today)$/i.test(answer ?? "") || inOrderOnOneLine(answer ?? "", /\b(?:show|see|view|list)\b/i, /\borders?\b/i);
}

async function sellerOrderFromSelection(db: AppDatabase, merchantId: string, metadata: SellerOrdersMetadata, answer: string): Promise<OrderRecord | undefined> {
  const trimmed = answer.trim();
  const index = /^\d+$/.test(trimmed) ? Number(trimmed) - 1 : -1;
  const id = index >= 0 ? metadata.orderIds?.[index] : undefined;

  if (id) {
    const order = await getOrder(db, id);
    return order.merchantId === merchantId ? order : undefined;
  }

  const upper = trimmed.toUpperCase();
  return (await ordersForMerchant(db, merchantId)).find((order) => order.orderNumber.toUpperCase() === upper);
}

function sellerOrderActionFromReply(answer: string): SellerOrderActionIntent | undefined {
  const normalized = answer.trim().toLowerCase().replaceAll(/[\s-]+/g, "_");

  if (normalized === "accept_order" || normalized === "confirm_stock" || normalized === "confirm") {
    return "confirm_stock";
  }

  if (normalized === "mark_preparing" || normalized === "preparing") {
    return "mark_preparing";
  }

  if (normalized === "mark_ready" || normalized === "ready") {
    return "mark_ready";
  }

  if (normalized === "request_dispatch" || normalized === "dispatch") {
    return "request_dispatch";
  }

  if (normalized === "confirm_dispatch" || normalized === "confirm_quote") return "confirm_dispatch";

  if (normalized === "complete_order" || normalized === "complete") return "complete_order";

  return undefined;
}

function sellerOrderActionForTurn(metadata: SellerOrdersMetadata, answer: string): SellerOrderActionIntent | undefined {
  if (metadata.acceptanceConfirmation && isBoundSellerOrderAcceptanceConfirmation(answer, metadata.acceptanceConfirmation)) {
    return "confirm_stock";
  }
  if (metadata.dispatchConfirmation && isBoundSellerOrderDispatchConfirmation(answer, metadata.dispatchConfirmation)) {
    return "confirm_dispatch";
  }
  const action = sellerOrderActionFromReply(answer);
  return action === "confirm_stock" || action === "confirm_dispatch" ? undefined : action;
}

function sellerOrderAcceptanceConfirmationId(token: string): string {
  return `confirm_acceptance:${token}`;
}

function sellerOrderAcceptanceCancellationId(token: string): string {
  return `cancel_acceptance:${token}`;
}

function sellerOrderDispatchConfirmationId(token: string): string {
  return `confirm_dispatch:${token}`;
}

function sellerOrderDispatchCancellationId(token: string): string {
  return `cancel_dispatch:${token}`;
}

function isBoundSellerOrderDispatchConfirmation(answer: string, confirmation: NonNullable<SellerOrdersMetadata["dispatchConfirmation"]>): boolean {
  return answer.trim() === sellerOrderDispatchConfirmationId(confirmation.token);
}

function isBoundSellerOrderDispatchCancellation(answer: string, confirmation: NonNullable<SellerOrdersMetadata["dispatchConfirmation"]>): boolean {
  return answer.trim() === sellerOrderDispatchCancellationId(confirmation.token);
}

const sellerOrderAcceptanceButtons = (token: string) => [
  { id: sellerOrderAcceptanceConfirmationId(token), title: "Confirm acceptance" },
  { id: "Update handoff", title: "Update handoff" },
  { id: sellerOrderAcceptanceCancellationId(token), title: "Not now" },
];

const sellerOrderDispatchButtons = (token: string) => [
  { id: sellerOrderDispatchConfirmationId(token), title: "Confirm dispatch" },
  { id: "Get help", title: "Get help" },
];

const sellerFollowUpButtons = (token: string) => [
  { id: sellerFollowUpConfirmationId(token), title: "Confirm send" },
  { id: sellerFollowUpEditId(token), title: "Edit" },
  { id: sellerFollowUpCancellationId(token), title: "Cancel" },
];

function isSellerOrderAcceptanceActionPayload(answer: string | undefined): boolean {
  return /^(?:confirm|cancel)_acceptance:/i.test(answer ?? "");
}

function isSellerOrderDispatchActionPayload(answer: string | undefined): boolean {
  return /^(?:confirm|cancel)_dispatch:/i.test(answer ?? "");
}

function isBoundSellerOrderAcceptanceConfirmation(
  answer: string | undefined,
  confirmation: NonNullable<SellerOrdersMetadata["acceptanceConfirmation"]>,
): boolean {
  return answer === sellerOrderAcceptanceConfirmationId(confirmation.token);
}

function isBoundSellerOrderAcceptanceCancellation(
  answer: string | undefined,
  confirmation: NonNullable<SellerOrdersMetadata["acceptanceConfirmation"]>,
): boolean {
  return answer === sellerOrderAcceptanceCancellationId(confirmation.token);
}

function sellerFollowUpConfirmationId(token: string): string {
  return `confirm_follow_up:${token}`;
}

function sellerFollowUpEditId(token: string): string {
  return `edit_follow_up:${token}`;
}

function sellerFollowUpCancellationId(token: string): string {
  return `cancel_follow_up:${token}`;
}

function isSellerFollowUpActionPayload(answer: string | undefined): boolean {
  return /^(?:confirm|edit|cancel)_follow_up:/i.test(answer ?? "");
}

function isBoundSellerFollowUpConfirmation(
  answer: string | undefined,
  confirmation: SellerCustomersMetadata["confirmation"],
): boolean {
  return Boolean(confirmation && answer === sellerFollowUpConfirmationId(confirmation.token));
}

function isBoundSellerFollowUpEdit(answer: string | undefined, confirmation: NonNullable<SellerCustomersMetadata["confirmation"]>): boolean {
  return answer === sellerFollowUpEditId(confirmation.token);
}

function isBoundSellerFollowUpCancellation(answer: string | undefined, confirmation: NonNullable<SellerCustomersMetadata["confirmation"]>): boolean {
  return answer === sellerFollowUpCancellationId(confirmation.token);
}

function storeSlug(name: string, id: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);

  return `${base || "store"}-${id.slice(0, 8)}`;
}

function roleContextForUser(user: UserRecord): ChatRoleContext {
  if (user.roles.includes("merchant_owner") || user.roles.includes("merchant_staff")) {
    return "seller";
  }

  return roleWithoutShop(user);
}

function roleWithoutShop(user: UserRecord): ChatRoleContext {
  return user.roles.includes("buyer") ? "buyer" : "unknown";
}

function chatIntentValue(value: string | undefined): ChatIntent | undefined {
  return value && CHAT_INTENTS.includes(value as ChatIntent) ? (value as ChatIntent) : undefined;
}

async function getMessageEvent(db: AppDatabase, id: string): Promise<MessageEventRecord> {
  const row = await db.queryOne<MessageEventRow>("SELECT * FROM message_events WHERE id = $1", [id]);

  if (!row) {
    throw new Error(`Message event not found: ${id}`);
  }

  return mapMessageEvent(row);
}

async function existingOutboundMessageByBody(db: AppDatabase, chatSessionId: string, body: string): Promise<MessageEventRecord | undefined> {
  const row = await db.queryOne<MessageEventRow>(
    "SELECT * FROM message_events WHERE chat_session_id = $1 AND direction = 'outbound' AND body = $2 ORDER BY created_at DESC, id DESC LIMIT 1",
    [chatSessionId, body],
  );

  return row ? mapMessageEvent(row) : undefined;
}

function mapChatSession(row: ChatSessionRow): ChatSessionRecord {
  return {
    id: row.id,
    channel: row.channel,
    userId: row.user_id ?? undefined,
    phoneNumber: row.phone_number,
    roleContext: row.role_context,
    currentIntent: row.current_intent ?? undefined,
    state: row.state,
    metadata: row.metadata_json ? (JSON.parse(row.metadata_json) as unknown) : undefined,
    startedAt: row.started_at,
    lastMessageAt: row.last_message_at,
    conversationIdentity: row.conversation_identity ?? `${row.channel}:${row.phone_number}`,
    platformConversationId: row.platform_conversation_id ?? row.id,
    stateVersion: row.state_version,
    stateSchemaVersion: row.state_schema_version,
    automationStatus: row.automation_status,
    latestProcessedEventId: row.latest_processed_event_id ?? undefined,
    latestProcessedOccurredAt: row.latest_processed_occurred_at ?? undefined,
    latestProcessedSequence: row.latest_processed_sequence ?? undefined,
    latestProcessedReceiptOrder: row.latest_processed_receipt_order ?? undefined,
  };
}

function mapMessageEvent(row: MessageEventRow): MessageEventRecord {
  return {
    id: row.id,
    chatSessionId: row.chat_session_id,
    provider: row.provider,
    direction: row.direction,
    providerMessageId: row.provider_message_id,
    messageType: row.message_type,
    body: row.body ?? undefined,
    mediaUrl: row.media_url ?? undefined,
    // On Neo's own messages the column lists markers, not an intent.
    parsedIntent: row.direction === "inbound" ? row.parsed_intent ?? undefined : undefined,
    aiResponseId: row.ai_response_id ?? undefined,
    rawPayload: row.raw_payload ? (JSON.parse(row.raw_payload) as unknown) : undefined,
    createdAt: row.created_at,
  };
}

function routeFromConversationPlan(plan: ConversationPlan): {
  intent: ChatIntent;
  roleContext: ChatRoleContext;
  state: string;
  action: ConversationAction;
  selectionIndex: number;
  needsClarification: boolean;
  clarificationQuestion: string;
} {
  return {
    intent: plan.intent,
    roleContext: plan.roleContext,
    state: initialStateForIntent(plan.intent),
    action: plan.action,
    selectionIndex: plan.selectionIndex,
    needsClarification: conversationPlanNeedsClarification(plan),
    clarificationQuestion: plan.clarificationQuestion,
  };
}

export function conversationPlanNeedsClarification(plan: ConversationPlan): boolean {
  if (plan.needsClarification) return true;

  // Preserve the fail-closed path for genuinely unresolved low-confidence turns.
  if (plan.confidence < 0.55 && (plan.missingInformation?.length || plan.clarificationQuestion.trim())) return true;

  // Read-only discovery is safe to attempt when the planner extracted a concrete
  // product query. Confidence remains an observability signal, not a generic
  // veto: structured planner responses always contain intents, so the historical
  // 0.85 threshold trapped otherwise complete product requests in a prompt loop.
  if (plan.intent === "buyer_discovery" && plan.extractedEntities?.productQuery?.trim()) return false;

  return false;
}

export function createConversationDecisionTrace(plan: ConversationPlan, body?: string, id: string = randomUUID()): ConversationDecisionTrace {
  const parsedPrice = plan.intent === "buyer_discovery" ? parseNigerianPriceConstraint(body ?? "") : undefined;
  return {
    id,
    providerResponseId: plan.providerResponseId,
    intents: plan.intents?.length ? plan.intents : [{ type: decisionIntentForPlan(plan), confidence: plan.confidence }],
    entities: {
      ...(plan.extractedEntities ?? {}),
      ...(parsedPrice?.minimumPriceNaira === undefined ? {} : { minimumPriceNaira: parsedPrice.minimumPriceNaira }),
      ...(parsedPrice?.maximumPriceNaira === undefined ? {} : { maximumPriceNaira: parsedPrice.maximumPriceNaira }),
    },
    proposedStateChanges: plan.proposedStateChanges ?? [],
    requiredTools: plan.requiredTools ?? [],
    missingInformation: plan.missingInformation ?? (plan.needsClarification && plan.clarificationQuestion ? [plan.clarificationQuestion] : []),
    requiresConfirmation: plan.requiresConfirmation ?? false,
    confirmationProvided: plan.confirmationProvided ?? false,
    responsePlan: plan.responsePlan ?? plan.reason,
    semanticDelta: plan.semanticDelta,
  };
}

function decisionIntentForPlan(plan: ConversationPlan): ConversationIntentType {
  if (plan.intent === "buyer_discovery") {
    if (plan.semanticDelta?.goal.type === "buyer_pre_action_reads") return "read_buyer_pre_action";
    if (plan.selectionIndex > 0) return "select_product";
    if (plan.action === "payment_mark_paid") return "start_checkout";
    return "search_products";
  }
  if (plan.intent === "order_tracking") {
    if (plan.semanticDelta?.goal.type === "buyer_order_cancellation") return "cancel_order";
    if (plan.semanticDelta?.goal.type === "buyer_refund_request") return "request_refund";
    if (plan.semanticDelta?.goal.type === "buyer_order_review") return "create_review";
    return "track_order";
  }
  if (plan.intent === "seller_orders" && plan.semanticDelta?.goal.type === "seller_order_reads") return "read_seller_orders";
  if (plan.intent === "seller_orders" && plan.semanticDelta?.goal.type === "seller_order_fulfilment_action") return "seller_order_fulfilment_action";
  if (plan.intent === "seller_payouts" && plan.semanticDelta?.goal.type === "seller_payout_reads") return "read_seller_payouts";
  if (plan.intent === "seller_customers" && plan.semanticDelta?.goal.type === "seller_customer_reads") return "read_seller_customers";
  if (plan.intent === "seller_customers" && plan.semanticDelta?.goal.type === "seller_customer_follow_up_action") return "seller_customer_follow_up_action";
  if (plan.intent === "seller_registration" && plan.semanticDelta?.goal.type === "seller_workspace_status_reads") return "read_seller_workspace_status";
  if (plan.intent === "seller_registration" && plan.semanticDelta?.goal.type === "seller_registration_action") return "seller_registration_action";
  if (plan.intent === "seller_registration" && plan.semanticDelta?.goal.type === "seller_protected_handoff_action") return "seller_protected_handoff_action";
  if (plan.intent === "product_creation" && plan.semanticDelta?.goal.type === "seller_product_reads") return "read_seller_products";
  if (plan.intent === "product_creation" && plan.semanticDelta?.goal.type === "seller_product_publication_action") return "seller_product_publication_action";
  if (plan.intent === "privacy_request") return "privacy_request";
  if (["seller_registration", "product_creation", "seller_payouts", "seller_orders", "seller_customers"].includes(plan.intent)) return "seller_action";
  return plan.intent === "unknown" ? "unknown" : "general_conversation";
}

export function groundPrivacyDeletionIntakePlan(plan: ConversationPlan, confirmationProvided = false): ConversationPlan {
  return {
    ...plan,
    intent: "privacy_request",
    action: "none",
    intents: [{ type: "privacy_request", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: ["record_privacy_request"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Record one verified-subject privacy deletion intake and explain admin review, expected handling, and retention without claiming deletion is complete.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "start", type: "privacy_deletion_intake" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundPrivacyDeletionReviewPlan(plan: ConversationPlan): ConversationPlan {
  return {
    ...plan,
    intent: "privacy_request",
    action: "none",
    intents: [{ type: "privacy_request", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: [],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Review or track the verified subject's privacy-deletion request without creating a request until the bound confirmation is used.",
    semanticDelta: undefined,
  };
}

/** With a position, the shopper picks again from the same list. Without one, the pick stays. */
type PickTurn = { position?: number };

function hasPickedProduct(discovery: BuyerDiscoveryMetadata | undefined): boolean {
  return discovery?.step === "selected" && Boolean(discovery.selectedVariantId);
}

/** The position when it is the whole message, such as "2" or "the first one, please". A sentence about a position gives none. */
function statedPosition(body: string | undefined): number | undefined {
  return buyerSelectionIndex(body?.trim().replace(/(?:,?\s+please)?[.!]*$/i, ""), undefined);
}

/**
 * What a message means once a product is picked. Only a message that is a position picks again, and only a plan that
 * names a product, colour, size or price starts a new search. Anything else keeps the pick, whatever position the plan gives.
 */
function pickedProductTurn(discovery: BuyerDiscoveryMetadata | undefined, body: string | undefined, planChangesSearch: boolean): PickTurn | undefined {
  if (!hasPickedProduct(discovery) || !optional(body) || isGroupDealSearch(body ?? "")) return undefined;
  const position = statedPosition(body);
  if (position && discovery?.recommendations?.length) return { position };
  return planChangesSearch ? undefined : {};
}

function conversationDecisionChangesSearch(trace: ConversationDecisionTrace): boolean {
  if (trace.entities.productQuery || trace.entities.colour || trace.entities.size || trace.entities.minimumPriceNaira || trace.entities.maximumPriceNaira) return true;
  return trace.proposedStateChanges.some((change) => ["buyer.productQuery", "buyer.colour", "buyer.size", "buyer.minimumPriceNaira", "buyer.maximumPriceNaira"].includes(change.path));
}

function mergeConversationToolExecutions(readPlan: ConversationReadPlanResult, completed: ConversationToolExecution[]): ConversationToolExecutionSnapshot[] {
  const byTool = new Map(readPlan.results.map((result) => [result.tool, result]));
  for (const execution of completed) {
    const existing = byTool.get(execution.tool);
    if (!existing || execution.status === "executed" || existing.status === "deferred_action") byTool.set(execution.tool, execution);
  }
  return readPlan.plan.map((step) => byTool.get(step.tool) ?? { tool: step.tool, status: "blocked", blocker: "not_executed" });
}

function groundedCatalogueSearchResult(
  execution: ConversationToolExecution | undefined,
): { query: string; matches: CatalogueToolFact[] } | undefined {
  if (execution?.status !== "executed" || !execution.result || typeof execution.result !== "object") return undefined;
  const result = execution.result as { query?: unknown; matches?: unknown };
  if (typeof result.query !== "string" || !result.query.trim() || !Array.isArray(result.matches)) return undefined;
  const matches = result.matches.filter((match): match is CatalogueToolFact => {
    if (!match || typeof match !== "object") return false;
    const item = match as Partial<CatalogueToolFact>;
    return typeof item.productId === "string"
      && typeof item.variantId === "string"
      && typeof item.title === "string"
      && typeof item.price === "number"
      && typeof item.availableForSale === "number";
  });
  if (matches.length !== result.matches.length) return undefined;
  return { query: result.query.trim(), matches };
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const expected = new Set(right);
  return expected.size === left.length && left.every((value) => expected.has(value));
}

function initialStateForIntent(intent: ChatIntent): string {
  return {
    seller_registration: "seller_registration_intent",
    product_creation: "product_creation_intent",
    seller_payouts: "seller_payouts_intent",
    seller_orders: "seller_orders_intent",
    seller_customers: "seller_customers_intent",
    buyer_discovery: "buyer_discovery_intent",
    order_tracking: "order_tracking_intent",
    privacy_request: "privacy_request_intent",
    unknown: "identified",
  }[intent];
}

function clarificationState(intent: ChatIntent): string {
  return intent === "unknown" ? "clarification_needed" : `${intent}_clarification`;
}

/** Tasks where Neo asks a seller about their own shop, so a question may ask about their prices and stock. */
const SELLER_INTENTS: ReadonlySet<ChatIntent> = new Set(["seller_registration", "product_creation", "seller_payouts", "seller_orders", "seller_customers"]);

/** Neo's own question for each task when the planner's question cannot be asked. */
const ASK_WHICH_PRODUCT_NAME = "Which product name did you mean?";
const INTENT_CLARIFICATION_QUESTIONS: Readonly<Record<ChatIntent, string>> = {
  seller_registration: "What's your business name?",
  product_creation: "What product would you like to list?",
  seller_payouts: "Which payout should I check?",
  seller_orders: "Which order should I open?",
  seller_customers: "Which customer should I help you follow up with?",
  buyer_discovery: "What product should I look for?",
  order_tracking: "What's your Neo order reference?",
  privacy_request: "What would you like Neo to delete?",
  unknown: "What would you like Neo to help you with?",
};

const SAY_IT_ANOTHER_WAY = "I’m not sure what you mean. Can you say it another way, or tell me what you want me to do?";
/** Marks the reply that asked, so only that question is handed to the next reading. */
const ASKED_MEANING = "asked_meaning";
const ASKED_MEANING_LIFETIME_MS = 30 * 60 * 1000;

/** The planner's own question when it passes the usual checks, otherwise a fixed one. */
async function meaningQuestion(planner: ConversationPlanner, plan: ConversationPlan, body: string, capabilities: readonly NeoCapability[]): Promise<string> {
  const question = plan.clarificationQuestion.trim();
  if (safeClarificationQuestion(question, "unknown") !== question) return SAY_IT_ANOTHER_WAY;
  const checked = await checkClarificationQuestion(planner.checkReply, { body, question, capabilities: [...capabilities], seller: false });
  return checked.approved ? question : SAY_IT_ANOTHER_WAY;
}

async function askedBecauseUnclear(db: AppDatabase, chatSessionId: string, now: string): Promise<string | undefined> {
  const last = await db.queryOne<{ body: string | null; parsed_intent: string | null }>(
    `SELECT body, parsed_intent FROM message_events WHERE chat_session_id = $1 AND direction = 'outbound' AND created_at >= $2
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [chatSessionId, new Date(Date.parse(now) - ASKED_MEANING_LIFETIME_MS).toISOString()],
  );
  return last?.parsed_intent?.split(" ").includes(ASKED_MEANING) ? last.body ?? undefined : undefined;
}

function clarificationQuestion(intent: ChatIntent): string {
  return INTENT_CLARIFICATION_QUESTIONS[intent];
}

/**
 * Questions Neo's own code writes (exact fixed literals or the deterministic product-identity question derived from the
 * buyer's own message). Any other question is model text and is asked only once it passed both checks. Note: the
 * numbered-choice question for ambiguous bounded references is handled directly by its own branch from the runtime
 * option count, never via a wildcard pattern here.
 */
function isCodeWrittenClarificationQuestion(question: string, body: string | undefined): boolean {
  const value = question.trim();
  if (FIXED_CLARIFICATION_QUESTIONS.has(value)) return true;
  return userExpressesProductIdentityUncertainty(body) && value === productIdentityClarificationQuestion(body);
}

const FIXED_CLARIFICATION_QUESTIONS: ReadonlySet<string> = new Set([
  ...Object.values(INTENT_CLARIFICATION_QUESTIONS),
  ASK_WHAT_TO_BUY,
  ASK_BUYING_OR_SELLING,
  ASK_CATEGORY_OR_PRODUCT,
  ASK_WHAT_TO_BUY_OR_BROWSE,
  ASK_WHICH_PRODUCT_NAME,
]);

/** The question to ask: a code-written one, or the planner's own only when that exact question passed the checks. */
function checkedClarificationQuestion(question: string, intent: ChatIntent, checked: { question: string; approved: boolean } | undefined, body: string | undefined): string {
  const value = safeClarificationQuestion(question, intent);
  if (isCodeWrittenClarificationQuestion(value, body)) return value;
  return checked?.approved && checked.question === value ? value : clarificationQuestion(intent);
}

function safeClarificationQuestion(question: string, intent: ChatIntent): string {
  const value = question.trim();
  const questionMarks = value.match(/\?/g)?.length ?? 0;
  const unsafe = /\b(?:wetin|abeg|una|dey|wey|pickup|collection|language|pidgin|email|phone number)\b/i.test(value);

  return value.length > 0 && value.length <= 140 && questionMarks === 1 && !unsafe ? value : clarificationQuestion(intent);
}

export function normalizeConversationPlan(value: Record<string, unknown>): ConversationPlan {
  const intent = stringValue(value.intent);
  const roleContext = stringValue(value.roleContext);
  const replyMode = stringValue(value.replyMode);
  const action = stringValue(value.action);
  const confidence = numberValue(value.confidence);
  const selectionIndex = numberValue(value.selectionIndex);
  const needsClarification = booleanValue(value.needsClarification);
  const intents = arrayValue(value.intents).map(normalizeConversationIntentDecision);
  const extractedEntities = normalizeConversationEntities(recordValue(value.extractedEntities));
  const proposedStateChanges = arrayValue(value.proposedStateChanges).map(normalizeConversationStateChange);
  const requiredTools = arrayValue(value.requiredTools).map((item) => {
    const tool = stringValue(item);
    if (!tool || !CONVERSATION_TOOL_NAMES.includes(tool as ConversationToolName)) throw new Error(`Conversation planner returned invalid tool: ${tool ?? "missing"}.`);
    return tool as ConversationToolName;
  });
  const missingInformation = arrayValue(value.missingInformation).map((item) => stringValue(item)?.trim()).filter((item): item is string => Boolean(item));
  const semanticDelta = normalizeSemanticTurnDelta(recordValue(value.semanticDelta));

  if (!intent || !CHAT_INTENTS.includes(intent as ChatIntent)) {
    throw new Error(`Conversation planner returned invalid intent: ${intent ?? "missing"}.`);
  }

  if (!roleContext || !CHAT_ROLE_CONTEXTS.includes(roleContext as ChatRoleContext)) {
    throw new Error(`Conversation planner returned invalid role context: ${roleContext ?? "missing"}.`);
  }

  if (!replyMode || !CONVERSATION_REPLY_MODES.includes(replyMode as ConversationReplyMode)) {
    throw new Error(`Conversation planner returned invalid reply mode: ${replyMode ?? "missing"}.`);
  }

  if (!action || !CONVERSATION_ACTIONS.includes(action as ConversationAction)) {
    throw new Error(`Conversation planner returned invalid action: ${action ?? "missing"}.`);
  }

  // Conversation is never consequential, so an unknown value falls back to none instead of failing the whole plan.
  const purpose = TURN_PURPOSES.find(item => item === value.purpose);
  const proposedConversationalAct = stringValue(value.conversationalAct);
  const conversationalAct: ConversationalAct = CONVERSATIONAL_ACTS.includes(proposedConversationalAct as ConversationalAct) ? proposedConversationalAct as ConversationalAct : "none";
  // Only discovery can ask for the catalogue overview, and a named product or any filter (budget, colour, size) wins over it.
  const overviewRequested = intent === "buyer_discovery" && booleanValue(value.catalogueOverview) === true && !extractedEntities?.productQuery?.trim()
    && extractedEntities?.minimumPriceNaira === undefined && extractedEntities?.maximumPriceNaira === undefined
    && !extractedEntities?.colour?.trim() && !extractedEntities?.size?.trim();

  return {
    intent: intent as ChatIntent,
    roleContext: roleContext as ChatRoleContext,
    confidence: confidence ?? 0,
    replyMode: replyMode as ConversationReplyMode,
    action: action as ConversationAction,
    selectionIndex: selectionIndex && selectionIndex > 0 ? Math.trunc(selectionIndex) : 0,
    needsClarification: needsClarification ?? false,
    clarificationQuestion: stringValue(value.clarificationQuestion) ?? "",
    language: stringValue(value.language) ?? "en-NG",
    reason: stringValue(value.reason) ?? "",
    intents,
    extractedEntities,
    proposedStateChanges,
    requiredTools,
    missingInformation,
    requiresConfirmation: booleanValue(value.requiresConfirmation) ?? false,
    confirmationProvided: booleanValue(value.confirmationProvided) ?? false,
    responsePlan: stringValue(value.responsePlan) ?? "",
    semanticDelta,
    ...(purpose ? { purpose } : {}),
    ...(stringValue(value.openItem)?.trim() ? { openItem: stringValue(value.openItem)!.trim() } : {}),
    ...(value.aboutPhoto === true ? { aboutPhoto: true } : {}),
    ...(value.understood === false ? { unclear: true as const } : {}),
    conversationalAct,
    catalogueOverview: overviewRequested,
  };
}

function normalizeSemanticTurnDelta(value: Record<string, unknown> | undefined): SemanticTurnDelta | undefined {
  if (!value) return undefined;
  const schemaVersion = stringValue(value.schemaVersion);
  if (schemaVersion !== SEMANTIC_TURN_DELTA_VERSION) throw new Error(`Conversation planner returned unsupported semantic delta version: ${schemaVersion ?? "missing"}.`);
  const dialogueActs = arrayValue(value.dialogueActs).map((item) => {
    const act = stringValue(item);
    if (!act || !ASSISTANT_DIALOGUE_ACTS.includes(act as SemanticTurnDelta["dialogueActs"][number])) throw new Error(`Conversation planner returned invalid dialogue act: ${act ?? "missing"}.`);
    return act as SemanticTurnDelta["dialogueActs"][number];
  });
  const goalValue = recordValue(value.goal);
  const goalOperation = stringValue(goalValue?.operation);
  const goalType = stringValue(goalValue?.type);
  if (!goalOperation || !ASSISTANT_GOAL_OPERATIONS.includes(goalOperation as SemanticTurnDelta["goal"]["operation"])) throw new Error(`Conversation planner returned invalid goal operation: ${goalOperation ?? "missing"}.`);
  if (goalType !== "buyer_product_discovery" && goalType !== "buyer_group_deal_discovery" && goalType !== "buyer_group_deal_participation" && goalType !== "buyer_cart_mutation" && goalType !== "buyer_checkout_staging" && goalType !== "buyer_confirmed_checkout" && goalType !== "buyer_order_cancellation" && goalType !== "buyer_refund_request" && goalType !== "buyer_order_review" && goalType !== "buyer_order_tracking" && goalType !== "buyer_pre_action_reads" && goalType !== "privacy_deletion_intake" && goalType !== "human_support_escalation" && goalType !== "seller_order_reads" && goalType !== "seller_payout_reads" && goalType !== "seller_customer_reads" && goalType !== "seller_workspace_status_reads" && goalType !== "seller_product_reads" && goalType !== "seller_registration_action" && goalType !== "seller_product_publication_action" && goalType !== "seller_order_fulfilment_action" && goalType !== "seller_customer_follow_up_action" && goalType !== "seller_protected_handoff_action") {
    throw new Error(`Conversation planner returned invalid goal type: ${goalType ?? "missing"}.`);
  }
  const constraints = arrayValue(value.constraints).map((constraintValue) => {
    const constraint = recordValue(constraintValue);
    const kind = stringValue(constraint?.kind);
    const operation = stringValue(constraint?.operation);
    if (!kind || !ASSISTANT_CONSTRAINT_KINDS.includes(kind as SemanticTurnDelta["constraints"][number]["kind"])) throw new Error(`Conversation planner returned invalid constraint kind: ${kind ?? "missing"}.`);
    if (!operation || !ASSISTANT_CONSTRAINT_OPERATIONS.includes(operation as SemanticTurnDelta["constraints"][number]["operation"])) throw new Error(`Conversation planner returned invalid constraint operation: ${operation ?? "missing"}.`);
    const rawValue = constraint?.value;
    const rawPreviousValue = constraint?.previousValue;
    const normalizedValue = typeof rawValue === "string" || typeof rawValue === "number" ? rawValue : undefined;
    const normalizedPreviousValue = typeof rawPreviousValue === "string" || typeof rawPreviousValue === "number" ? rawPreviousValue : undefined;
    return {
      kind: kind as SemanticTurnDelta["constraints"][number]["kind"],
      operation: operation as SemanticTurnDelta["constraints"][number]["operation"],
      ...(normalizedValue === undefined ? {} : { value: normalizedValue }),
      ...(normalizedPreviousValue === undefined ? {} : { previousValue: normalizedPreviousValue }),
    };
  });
  const referenceValue = recordValue(value.reference);
  const referenceType = stringValue(referenceValue?.type);
  if (referenceType && !ASSISTANT_REFERENCE_TYPES.includes(referenceType as NonNullable<SemanticTurnDelta["reference"]>["type"])) throw new Error(`Conversation planner returned invalid reference type: ${referenceType}.`);
  const clarification = stringValue(value.clarification);
  if (clarification !== "proceed" && clarification !== "ask_one_targeted_question") throw new Error(`Conversation planner returned invalid clarification policy: ${clarification ?? "missing"}.`);
  return {
    schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
    dialogueActs,
    goal: { operation: goalOperation as SemanticTurnDelta["goal"]["operation"], type: goalType },
    constraints,
    ...(referenceType ? { reference: { type: referenceType as NonNullable<SemanticTurnDelta["reference"]>["type"], outcomeId: optional(stringValue(referenceValue?.outcomeId)) } } : {}),
    clarification,
  };
}

function normalizeConversationIntentDecision(value: unknown): ConversationIntentDecision {
  const item = recordValue(value);
  const type = stringValue(item?.type);
  const confidence = numberValue(item?.confidence);
  if (!type || !CONVERSATION_INTENT_TYPES.includes(type as ConversationIntentType)) throw new Error(`Conversation planner returned invalid decision intent: ${type ?? "missing"}.`);
  return { type: type as ConversationIntentType, confidence: Math.max(0, Math.min(1, confidence ?? 0)) };
}

function normalizeConversationEntities(value: Record<string, unknown> | undefined): ConversationEntities {
  const firstMinimum = positiveNaira(numberValue(value?.minimumPriceNaira));
  const firstMaximum = positiveNaira(numberValue(value?.maximumPriceNaira));
  const minimumPriceNaira = firstMinimum !== undefined && firstMaximum !== undefined ? Math.min(firstMinimum, firstMaximum) : firstMinimum;
  const maximumPriceNaira = firstMinimum !== undefined && firstMaximum !== undefined ? Math.max(firstMinimum, firstMaximum) : firstMaximum;
  return {
    productQuery: optional(stringValue(value?.productQuery)),
    productId: optional(stringValue(value?.productId)),
    colour: optional(stringValue(value?.colour)),
    size: optional(stringValue(value?.size)),
    quantity: positiveInteger(numberValue(value?.quantity)),
    location: optional(stringValue(value?.location)),
    deliveryTiming: optional(stringValue(value?.deliveryTiming)),
    minimumPriceNaira,
    maximumPriceNaira,
    orderReference: optional(stringValue(value?.orderReference)),
    otherWishes: optional(stringValue(value?.otherWishes)),
    saveHome: value?.saveHome === "yes" || value?.saveHome === "no" ? value.saveHome : undefined,
    requestedVariants: arrayValue(value?.requestedVariants).map((entry) => {
      const variant = recordValue(entry);
      return {
        size: optional(stringValue(variant?.size)),
        colour: optional(stringValue(variant?.colour)),
        quantity: positiveInteger(numberValue(variant?.quantity)) ?? 1,
      };
    }).filter((variant) => Boolean(variant.size || variant.colour)),
  };
}

function normalizeConversationStateChange(value: unknown): ConversationStateChange {
  const item = recordValue(value);
  const operation = stringValue(item?.operation);
  const path = stringValue(item?.path);
  if (!operation || !["set", "add", "remove", "clear"].includes(operation)) throw new Error(`Conversation planner returned invalid state operation: ${operation ?? "missing"}.`);
  if (!path || !CONVERSATION_STATE_PATHS.includes(path as ConversationStateChange["path"])) throw new Error(`Conversation planner returned invalid state path: ${path ?? "missing"}.`);
  return {
    operation: operation as ConversationStateChange["operation"],
    path: path as ConversationStateChange["path"],
    value: optional(stringValue(item?.value)),
  };
}

/** A caller that says nothing about the person gets no shop work. */
function plannerCapabilities(input: ConversationPlannerInput) {
  return input.offered ?? capabilitiesForTurn({
    commerceEnabled: input.commerceEnabled !== false, paymentPending: input.session?.state === "buyer_order_payment_pending",
  });
}

function constrainConversationPlan(plan: ConversationPlan, input: ConversationPlannerInput): ConversationPlan {
  return groundConcreteBuyerDiscoveryPlan(constrainConversationPlanRules(plan, input), input.body);
}

function constrainConversationPlanRules(plan: ConversationPlan, input: ConversationPlannerInput): ConversationPlan {
  const message = input.body?.trim() ?? "";
  const offers = (intent: ChatIntent) => offeredVocabulary(plannerCapabilities(input)).intents.includes(intent);
  const inferredBuyerAction = buyerPendingConversationAction(message, input.session);
  const englishPlan = { ...plan, language: "en-NG", action: inferredBuyerAction ?? plan.action };
  const actionLabel = message.toLowerCase();
  const explicitSelectionIndex = buyerSelectionIndex(message, undefined);
  const contextualBuyerDecision = plan.intents?.filter((intent) => [
    "search_products",
    "select_product",
    "modify_cart",
    "ask_product_question",
    "ask_delivery_question",
    "ask_trust_question",
    "start_checkout",
  ].includes(intent.type));

  if (input.session?.currentIntent === "buyer_discovery" && contextualBuyerDecision?.length) {
    return {
      ...englishPlan,
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: Math.max(plan.confidence, ...contextualBuyerDecision.map((intent) => intent.confidence)),
      action: englishPlan.action === "share_group_deal" || englishPlan.action === "payment_mark_paid" ? englishPlan.action : "none",
      needsClarification: plan.needsClarification,
    };
  }

  if (
    input.session?.currentIntent === "buyer_discovery"
    && /(?:recommendation|buyer_discovery_results)/.test(input.session.state)
    && explicitSelectionIndex !== undefined
  ) {
    return {
      ...englishPlan,
      intent: "buyer_discovery",
      roleContext: "buyer",
      action: "none",
      selectionIndex: explicitSelectionIndex,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (inferredBuyerAction) {
    return {
      ...englishPlan,
      intent: "buyer_discovery",
      roleContext: "buyer",
      action: inferredBuyerAction,
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (["shop products", "group deals"].includes(actionLabel)) {
    return {
      ...englishPlan,
      intent: "buyer_discovery",
      roleContext: "buyer",
      action: "none",
      selectionIndex: 0,
      needsClarification: actionLabel === "shop products",
      clarificationQuestion: actionLabel === "shop products" ? ASK_WHAT_TO_BUY : "",
    };
  }

  if (["sell a product", "add product"].includes(actionLabel) && offers("product_creation")) {
    return {
      ...englishPlan,
      intent: "product_creation",
      roleContext: "seller",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (["track order", "try another order"].includes(actionLabel)) {
    return {
      ...englishPlan,
      intent: "order_tracking",
      roleContext: "buyer",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (isGeneralHelpRequest(message)) {
    return {
      ...englishPlan,
      intent: "unknown",
      roleContext: input.session?.roleContext ?? "unknown",
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: clarificationQuestion("unknown"),
    };
  }

  if (isSellerVerificationCommand(message) && offers("seller_orders")) {
    return {
      ...englishPlan,
      intent: "seller_registration",
      roleContext: "seller",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (isGroupDealSearch(message)) {
    return {
      ...englishPlan,
      intent: "buyer_discovery",
      roleContext: "buyer",
      action: inferredBuyerAction ?? "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (isBroadBuyerRequest(message)) {
    return {
      ...englishPlan,
      intent: "buyer_discovery",
      roleContext: "buyer",
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: ASK_WHAT_TO_BUY,
    };
  }

  if (input.session?.currentIntent === "order_tracking" && ratingFromReview(message)) {
    return {
      ...englishPlan,
      intent: "order_tracking",
      roleContext: "buyer",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (isUnsafePaymentMutationRequest(message)) {
    return {
      ...englishPlan,
      intent: "unknown",
      roleContext: input.session?.roleContext ?? englishPlan.roleContext,
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: "What would you like Neo to help you with?",
    };
  }

  if (/\bdelet(?:e)?\s+(?:all\s+)?(?:my\s+)?(?:neo\s+)?data\b/i.test(message) || inOrder(message, /\b(?:make|submit|open|start)\b/i, /\bdeletion request\b/i)) {
    return {
      ...englishPlan,
      intent: "privacy_request",
      roleContext: input.session?.roleContext ?? englishPlan.roleContext,
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (/\bfind\b(?:(?!\bfind\b).)*\bverified\s+sellers?\b/i.test(message)) {
    return {
      ...englishPlan,
      intent: "buyer_discovery",
      roleContext: "buyer",
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: safeClarificationQuestion(englishPlan.clarificationQuestion, "buyer_discovery"),
    };
  }

  if (englishPlan.intent === "seller_registration") {
    return { ...englishPlan, roleContext: "seller", action: "none", needsClarification: false, clarificationQuestion: "" };
  }

  if (englishPlan.intent === "unknown") {
    return {
      ...englishPlan,
      ...(englishPlan.purpose && englishPlan.purpose !== "answer" && !englishPlan.needsClarification
        && !englishPlan.clarificationQuestion.trim() && englishPlan.action === "none" && !englishPlan.selectionIndex
        ? { defaultedClarification: true as const } : {}),
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: safeClarificationQuestion(englishPlan.clarificationQuestion, "unknown"),
    };
  }

  if (["product_creation", "seller_payouts", "seller_orders", "seller_customers", "order_tracking"].includes(englishPlan.intent)) {
    return {
      ...englishPlan,
      roleContext: englishPlan.intent === "order_tracking" ? "buyer" : "seller",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
    };
  }

  if (englishPlan.intent === "buyer_discovery") {
    const needsClarification = englishPlan.needsClarification || isBroadBuyerRequest(message);
    return {
      ...englishPlan,
      roleContext: "buyer",
      needsClarification,
      clarificationQuestion: needsClarification ? safeClarificationQuestion(englishPlan.clarificationQuestion, "buyer_discovery") : "",
    };
  }

  if (input.session?.state !== "buyer_order_payment_pending" && englishPlan.action !== "none") {
    return { ...englishPlan, action: "none" };
  }

  return englishPlan.intent === "privacy_request"
    ? { ...englishPlan, action: "none", selectionIndex: 0, needsClarification: false, clarificationQuestion: "" }
    : englishPlan;
}

export function groundConcreteBuyerDiscoveryPlan(plan: ConversationPlan, body: string | undefined): ConversationPlan {
  if (plan.intent === "buyer_discovery" && !plan.needsClarification && userExpressesProductIdentityUncertainty(body)) {
    const question = productIdentityClarificationQuestion(body);
    return {
      ...plan,
      roleContext: "buyer",
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: question,
      extractedEntities: {},
      proposedStateChanges: [],
      requiredTools: [],
      missingInformation: [question],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Ask one targeted product-name question before catalogue search.",
      semanticDelta: plan.semanticDelta ? {
        ...plan.semanticDelta,
        dialogueActs: ["ask"],
        constraints: [],
        clarification: "ask_one_targeted_question",
      } : undefined,
    };
  }
  if (plan.intent === "order_tracking" && isPlainOrderTrackingRead(body)) {
    return {
      ...plan,
      roleContext: "buyer",
      action: "none",
      intents: [{ type: "track_order", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
      requiredTools: ["get_order_status"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      needsClarification: false,
      clarificationQuestion: "",
      responsePlan: "Read only the verified buyer's order status and disclose no facts when authorization fails.",
      semanticDelta: {
        schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
        dialogueActs: ["ask"],
        goal: { operation: "continue", type: "buyer_order_tracking" },
        constraints: [],
        reference: { type: "active_goal" },
        clarification: "proceed",
      },
    };
  }
  if (plan.intent === "buyer_discovery" && isGroupDealSearch(body ?? "")) {
    return {
      ...plan,
      intents: [{ type: "search_group_deals", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
      requiredTools: mergeRequiredConversationTools((plan.requiredTools ?? []).filter((tool) => tool !== "search_products"), ["search_active_group_deals"]),
      missingInformation: [],
      needsClarification: false,
      clarificationQuestion: "",
      responsePlan: "Search the public active group-deal read model and report only the exact grounded outcome.",
      semanticDelta: plan.semanticDelta ? {
        ...plan.semanticDelta,
        goal: { ...plan.semanticDelta.goal, type: "buyer_group_deal_discovery" },
      } : undefined,
    };
  }
  const productQuery = plan.extractedEntities?.productQuery?.trim();
  if (
    plan.intent !== "buyer_discovery"
    || !plan.needsClarification
    || plan.confidence < 0.55
    || !isConcreteBuyerProductQuery(productQuery)
    || isBroadBuyerRequest(body ?? "")
    || userExpressesProductIdentityUncertainty(body)
  ) {
    return plan;
  }

  return {
    ...plan,
    needsClarification: false,
    clarificationQuestion: "",
    requiredTools: mergeRequiredConversationTools(plan.requiredTools ?? [], ["search_products"]),
    missingInformation: [],
    responsePlan: "Search the grounded product phrase and report only backend catalogue availability.",
  };
}

function groundExplicitBuyerPriceLimitRemovalPlan(
  plan: ConversationPlan,
  currentState: CommerceSessionState,
): ConversationPlan {
  const currentProduct = currentState.buyer.productQuery?.trim();
  const plannedProduct = plan.extractedEntities?.productQuery?.trim();
  const productQuery = plannedProduct || currentProduct;
  const priceConstraints: SemanticTurnDelta["constraints"] = [
    ...(currentState.buyer.minimumPriceNaira === undefined
      ? []
      : [{ kind: "minimum_price_naira" as const, operation: "remove" as const, previousValue: currentState.buyer.minimumPriceNaira }]),
    ...(currentState.buyer.maximumPriceNaira === undefined
      ? []
      : [{ kind: "maximum_price_naira" as const, operation: "remove" as const, previousValue: currentState.buyer.maximumPriceNaira }]),
  ];
  if (!priceConstraints.length) return plan;

  const existingDelta = plan.semanticDelta;
  const nonPriceConstraints = existingDelta?.constraints.filter(
    (constraint) => constraint.kind !== "minimum_price_naira" && constraint.kind !== "maximum_price_naira",
  ) ?? [];
  if (currentProduct && !nonPriceConstraints.some((constraint) => constraint.kind === "product")) {
    nonPriceConstraints.push({ kind: "product", operation: "keep", value: currentProduct });
  }
  const extractedEntities = { ...(plan.extractedEntities ?? {}) };
  delete extractedEntities.minimumPriceNaira;
  delete extractedEntities.maximumPriceNaira;
  if (!extractedEntities.productQuery && productQuery) extractedEntities.productQuery = productQuery;

  return {
    ...plan,
    roleContext: "buyer",
    action: "none",
    needsClarification: productQuery ? false : plan.needsClarification,
    clarificationQuestion: productQuery ? "" : plan.clarificationQuestion,
    extractedEntities,
    proposedStateChanges: [
      ...(plan.proposedStateChanges ?? []).filter(
        (change) => change.path !== "buyer.minimumPriceNaira" && change.path !== "buyer.maximumPriceNaira",
      ),
      ...(currentState.buyer.minimumPriceNaira === undefined ? [] : [{ operation: "clear" as const, path: "buyer.minimumPriceNaira" as const }]),
      ...(currentState.buyer.maximumPriceNaira === undefined ? [] : [{ operation: "clear" as const, path: "buyer.maximumPriceNaira" as const }]),
    ],
    requiredTools: productQuery ? mergeRequiredConversationTools(plan.requiredTools ?? [], ["search_products"]) : plan.requiredTools,
    missingInformation: productQuery ? [] : plan.missingInformation,
    responsePlan: productQuery
      ? "Remove every previous price bound, keep the current product request, and report only grounded catalogue availability."
      : plan.responsePlan,
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["relax", "search"],
      goal: existingDelta?.goal ?? { operation: "continue", type: "buyer_product_discovery" },
      constraints: [...nonPriceConstraints, ...priceConstraints],
      reference: existingDelta?.reference ?? { type: "active_goal" },
      clarification: productQuery ? "proceed" : "ask_one_targeted_question",
    },
  };
}

export function groundGroupDealParticipationActionPlan(plan: ConversationPlan): ConversationPlan {
  return {
    ...plan,
    intent: "buyer_discovery",
    roleContext: "buyer",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    intents: [{ type: "join_group_deal", confidence: Math.max(plan.confidence, 0.95) }],
    requiredTools: ["join_group_deal"],
    missingInformation: [],
    requiresConfirmation: true,
    confirmationProvided: true,
    responsePlan: "Execute only the exact buyer-bound pending group-deal participation action and report committed evidence.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "continue", type: "buyer_group_deal_participation" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundBuyerCheckoutActionPlan(plan: ConversationPlan, phase: "cart" | "quote" | "confirm"): ConversationPlan {
  const confirmed = phase === "confirm";
  return {
    ...plan,
    intent: "buyer_discovery",
    roleContext: "buyer",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    intents: [{ type: phase === "cart" ? "modify_cart" : "start_checkout", confidence: Math.max(plan.confidence, 0.95) }],
    requiredTools: phase === "cart" ? ["update_buyer_cart"] : phase === "quote" ? ["accept_checkout_quote"] : ["create_order", "initiate_payment"],
    missingInformation: [],
    requiresConfirmation: confirmed,
    confirmationProvided: confirmed,
    responsePlan: phase === "cart"
      ? "Persist only the exact verified buyer catalogue cart and report its canonical version."
      : phase === "quote"
        ? "Stage only the exact buyer address and current quote for later digest-bound confirmation."
        : "Execute only the exact buyer-bound pending checkout and report committed order and payment evidence.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: [phase === "cart" ? "select" : "confirm"],
      goal: { operation: "continue", type: phase === "cart" ? "buyer_cart_mutation" : phase === "quote" ? "buyer_checkout_staging" : "buyer_confirmed_checkout" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundBuyerCheckoutCompletionPlan(plan: ConversationPlan): ConversationPlan {
  const grounded = groundBuyerCheckoutActionPlan(plan, "quote");
  return {
    ...grounded,
    requiredTools: ["update_buyer_cart", "accept_checkout_quote"],
    responsePlan: "Persist the exact signed one-shop Flow cart and stage its reviewed address, quote, and payment method for later digest-bound confirmation.",
  };
}

function groundBuyerPaymentMethodPlan(plan: ConversationPlan): ConversationPlan {
  return {
    ...plan,
    intent: "buyer_discovery",
    roleContext: "buyer",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    intents: [{ type: "start_checkout", confidence: Math.max(plan.confidence, 0.95) }],
    requiredTools: [],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    responsePlan: "Stage only the signed payment-method choice, then render the exact checkout authorization exposed as Pay Now, Edit Checkout, or Cancel.",
    semanticDelta: undefined,
  };
}

export function groundBuyerPostPurchaseActionPlan(
  plan: ConversationPlan,
  action: "cancel_order" | "request_refund" | "create_review",
  confirmationProvided: boolean,
): ConversationPlan {
  const requiresConfirmation = action !== "create_review";
  const goalType = action === "cancel_order"
    ? "buyer_order_cancellation"
    : action === "request_refund"
      ? "buyer_refund_request"
      : "buyer_order_review";
  return {
    ...plan,
    intent: "order_tracking",
    roleContext: "buyer",
    action: "none",
    selectionIndex: 0,
    needsClarification: false,
    clarificationQuestion: "",
    intents: [{ type: action, confidence: Math.max(plan.confidence, 0.95) }],
    requiredTools: ["get_order_status", action],
    missingInformation: [],
    requiresConfirmation,
    confirmationProvided: requiresConfirmation ? confirmationProvided : true,
    responsePlan: action === "cancel_order"
      ? "Revalidate the exact buyer-owned unpaid order and cancel it only after its digest-bound confirmation."
      : action === "request_refund"
        ? "Revalidate the exact buyer-owned captured payment and request finance review only after its digest-bound confirmation; never initiate a provider refund."
        : "Revalidate the exact buyer-owned delivered order and create at most one verified review from the explicit rating.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: [action === "cancel_order" ? "cancel" : "confirm"],
      goal: { operation: "continue", type: goalType },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundSellerOrderReadPlan(
  plan: ConversationPlan,
  input: { mode: "list" | "detail"; resume?: boolean },
): ConversationPlan {
  const tool = input.mode === "list" ? "list_seller_orders" as const : "get_seller_order" as const;
  return {
    ...plan,
    intent: "seller_orders",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "read_seller_orders", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: [tool],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: input.mode === "list"
      ? "Read only the verified seller's merchant-scoped order work list."
      : "Read only one verified seller-owned order detail from the current bounded selection.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: [input.resume ? "resume_goal" : input.mode === "detail" ? "select" : "ask"],
      goal: { operation: input.resume ? "resume" : "continue", type: "seller_order_reads" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundSellerOrderFulfilmentActionPlan(plan: ConversationPlan, action: SellerOrderActionIntent): ConversationPlan {
  return {
    ...plan,
    intent: "seller_orders",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "seller_order_fulfilment_action", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: [`seller_order_${action}`],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: true,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Execute exactly one current merchant-owned legal fulfilment transition and ground its durable result.",
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "seller_order_fulfilment_action" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
  };
}

export function groundSellerCustomerFollowUpActionPlan(plan: ConversationPlan): ConversationPlan {
  return {
    ...plan,
    intent: "seller_customers",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "seller_customer_follow_up_action", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: ["queue_seller_customer_follow_up"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: true,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Queue exactly one approved follow-up template for the selected merchant-owned customer without creating a buyer session or claiming delivery.",
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "seller_customer_follow_up_action" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
  };
}

export function groundSellerProtectedHandoffActionPlan(plan: ConversationPlan): ConversationPlan {
  return {
    ...plan,
    intent: "seller_registration",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "seller_protected_handoff_action", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: ["open_seller_protected_handoff"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: true,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Open only the current owner-bound protected identity and payout setup handoff; accept no secrets in chat and claim no provider success or money movement.",
    semanticDelta: { schemaVersion: SEMANTIC_TURN_DELTA_VERSION, dialogueActs: ["confirm"], goal: { operation: "continue", type: "seller_protected_handoff_action" }, constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
  };
}

export function groundSellerPayoutReadPlan(
  plan: ConversationPlan,
  input: { resume?: boolean },
): ConversationPlan {
  return {
    ...plan,
    intent: "seller_payouts",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "read_seller_payouts", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: ["get_seller_payout_summary"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Read only the verified seller's merchant-scoped payout ledger totals and current payout eligibility.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: [input.resume ? "resume_goal" : "ask"],
      goal: { operation: input.resume ? "resume" : "continue", type: "seller_payout_reads" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundSellerCustomerReadPlan(
  plan: ConversationPlan,
  input: { mode: "list" | "detail"; resume?: boolean },
): ConversationPlan {
  const tool = input.mode === "list" ? "list_seller_customers" as const : "get_seller_customer" as const;
  return {
    ...plan,
    intent: "seller_customers",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "read_seller_customers", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: [tool],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: input.mode === "list"
      ? "Read only the verified seller's merchant-scoped customer list."
      : "Read only one verified seller-owned customer detail from the current bounded selection.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: [input.resume ? "resume_goal" : input.mode === "detail" ? "select" : "ask"],
      goal: { operation: input.resume ? "resume" : "continue", type: "seller_customer_reads" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundSellerWorkspaceStatusReadPlan(
  plan: ConversationPlan,
  input: { resume?: boolean },
): ConversationPlan {
  return {
    ...plan,
    intent: "seller_registration",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "read_seller_workspace_status", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: ["get_seller_workspace_status"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Read only the authenticated seller's current owner-bound merchant, store, verification status, and protected next-step availability.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: [input.resume ? "resume_goal" : "ask"],
      goal: { operation: input.resume ? "resume" : "continue", type: "seller_workspace_status_reads" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundSellerRegistrationActionPlan(plan: ConversationPlan): ConversationPlan {
  return {
    ...plan,
    intent: "seller_registration",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "seller_registration_action", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: ["create_seller_workspace"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: true,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Create or resume exactly one identity-bound seller workspace without starting verification.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "start", type: "seller_registration_action" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundBuyerPreActionReadPlan(
  plan: ConversationPlan,
  input: { includeSavedCart: boolean },
): ConversationPlan {
  return {
    ...plan,
    intent: "buyer_discovery",
    roleContext: "buyer",
    action: "none",
    intents: [{ type: "read_buyer_pre_action", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: input.includeSavedCart
      ? ["get_buyer_saved_cart", "get_buyer_pending_checkout"]
      : ["get_buyer_pending_checkout"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: input.includeSavedCart
      ? "Resume only the latest bounded buyer-owned cart after exact current cart and pending-checkout reads."
      : "Read only the current buyer-owned pending-checkout state and require its action-specific confirmation.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: [input.includeSavedCart ? "resume_goal" : "ask"],
      goal: { operation: input.includeSavedCart ? "resume" : "continue", type: "buyer_pre_action_reads" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundSellerProductReadPlan(
  plan: ConversationPlan,
  input: { mode: "catalogue" | "draft"; resume?: boolean },
): ConversationPlan {
  return {
    ...plan,
    intent: "product_creation",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "read_seller_products", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: [input.mode === "catalogue" ? "list_seller_catalogue" : "get_seller_product_draft"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: false,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: input.mode === "catalogue"
      ? "Read only the authenticated seller's current owner-bound store catalogue and listing state."
      : "Revalidate and read only the exact authenticated seller-owned product draft checkpoint without publishing or changing it.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: [input.resume ? "resume_goal" : "ask"],
      goal: { operation: input.resume ? "resume" : "continue", type: "seller_product_reads" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

export function groundSellerProductPublicationActionPlan(plan: ConversationPlan): ConversationPlan {
  return {
    ...plan,
    intent: "product_creation",
    roleContext: "seller",
    action: "none",
    intents: [{ type: "seller_product_publication_action", confidence: Math.max(plan.confidence, plan.intents?.[0]?.confidence ?? 0) }],
    requiredTools: ["publish_seller_product"],
    missingInformation: [],
    requiresConfirmation: false,
    confirmationProvided: true,
    needsClarification: false,
    clarificationQuestion: "",
    responsePlan: "Publish only the exact current owner-bound confirmed product draft and initial inventory.",
    semanticDelta: {
      schemaVersion: SEMANTIC_TURN_DELTA_VERSION,
      dialogueActs: ["confirm"],
      goal: { operation: "continue", type: "seller_product_publication_action" },
      constraints: [],
      reference: { type: "active_goal" },
      clarification: "proceed",
    },
  };
}

function isPlainOrderTrackingRead(body: string | undefined): boolean {
  return !buyerOrderRemedyRequest(body)
    && !parsePendingOrderRemedyConfirmation(body)
    && !ratingFromReview(body)
    && !isGenericOrWrongActionConfirmation(body);
}

function isConcreteBuyerProductQuery(query: string | undefined): boolean {
  const value = query?.toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim() ?? "";
  if (!value) return false;
  return !/^(?:(?:a|an|the|another|other)\s+)?(?:anything|something|stuff|things?|items?|products?|options?|recommendations?|suggestions?)(?:\s+(?:else|different|nice|affordable))?$/.test(value);
}

function userExpressesProductIdentityUncertainty(body: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[’]/g, "'").replaceAll(/[^a-z0-9']+/g, " ").trim() ?? "";
  return /\b(?:i\s+)?(?:think|guess|believe)\b[\s\S]{0,60}\b(?:called|named|spelled|or)\b/.test(value)
    || /\b(?:not\s+sure|unsure)\b/.test(value)
    || /\b(?:might|could|may)\s+be\b/.test(value)
    || /\b(?:can(?:not|'t)|do(?:\s+not|n't))\s+remember\b/.test(value)
    || /\b(?:maybe|perhaps)\s+(?:it(?:'s|\s+is)|called|named|spelled)\b/.test(value)
    || /\bwhat(?:'s|\s+is)\s+it\s+called\b/.test(value);
}

function productIdentityClarificationQuestion(body: string | undefined): string {
  const alternatives = body?.match(/\b([A-Za-z0-9][A-Za-z0-9'-]{0,39})\s+or\s+([A-Za-z0-9][A-Za-z0-9'-]{0,39})\b/i);
  return alternatives
    ? `Did you mean ${alternatives[1]} or ${alternatives[2]}?`
    : ASK_WHICH_PRODUCT_NAME;
}

function buyerPendingConversationAction(
  body: string,
  session: ConversationPlannerInput["session"],
): ConversationAction | undefined {
  if (session?.currentIntent !== "buyer_discovery" || session.state !== "buyer_order_payment_pending") return undefined;
  if (/\b(?:share|send|forward)\b[\s\S]{0,60}\b(?:group\s+(?:deal|buy)|deal)\b/i.test(body)) return "share_group_deal";
  if (/\b(?:i(?:'ve| have)?\s+paid|payment\s+(?:is\s+)?done|sent\s+(?:the\s+)?(?:money|payment)|made\s+(?:the\s+)?payment)\b/i.test(body)) return "payment_mark_paid";
  return undefined;
}

function isBroadBuyerRequest(body: string): boolean {
  const value = body.toLowerCase().replaceAll(/[’']/g, "'").replaceAll(/[^a-z0-9₦]+/g, " ").trim();
  return /^(?:i m buying(?:\s+is anything for sale yet)?|i am buying|i want to buy something|i want to buy|i want to shop(?: now)?|i want to see products|i (?:need|want) something nice|i need a gift|help me buy something|can i browse|let me browse products|switch me to shopping|can i buy instead|actually i want to buy|i changed my mind i am buying|show me what is available|what can i (?:buy|shop for)|what are people selling|what do sellers have|do you have products|anything affordable|are there any deals|find verified sellers near me|find something for delivery today|am buyin wat una get|need somtin for monday)$/.test(value);
}

function isCategoryBrowseRequest(body: string): boolean {
  if (isBroadBuyerRequest(body)) return true;

  return isExplicitCategoryBrowseRequest(body)
    || /^(?:suggest(?: me)?(?: something)?|show me (?:something|someting) else|any recommendations?|what (?:else|(?:other|pther) (?:thing|things|item|items|product|products)) can i buy)$/.test(normalizedCategoryBrowseText(body));
}

function isHousingSearch(body = ""): boolean {
  const words = (savedRequestProduct(body) ?? body).trim().toLowerCase().replace(/\s+/g, " ").replace(/^(?:please\s+)?(?:(?:can|could) you (?:help me )?)?(?:(?:find|show|get)\s+(?:me\s+)?|i (?:want|need)\s+|(?:i'm |i am )?looking for\s+)?(?:(?:to )?(?:rent|buy)\s+)?(?:an?\s+)?/, "");
  if (/^home[.!?]*$/.test(words)) return false;
  // "Flats" can be shoes. Require a rental or bedroom cue for the plural.
  if (/^flats\b/.test(words) && !/\brent\b/i.test(body)) return false;
  return /^(?:\d+[- ]?(?:bed(?:room)?s?|br)\s+)?(?:apartments?|flats?|houses?|homes?|self[- ]contain(?:ed)?(?: apartment)?)(?:[.!?]*$|\s+(?:in|around|near|at|for rent|to rent|to buy|under|below|within)\b)/.test(words)
    || /^\d+[- ]?(?:bed(?:room)?s?|br)\s+(?:in|around|near)\b/.test(words);
}

type SearchBuyer = CommerceSessionState["buyer"];

// The planner can include the spoken amount in the product, with punctuation changed.
// Keep price in the numeric fields only, so the catalogue and the save offer see one limit.
function reconcileSearchBudget(body: string, previous: SearchBuyer, buyer: SearchBuyer) {
  const price = parseNigerianPriceConstraint(body);
  const unlimited = isExplicitBuyerPriceLimitRemoval(body);
  let product = buyer.productQuery ?? "";
  const storageOnly = /^(?:only )?\d+\s*(?:gb|tb)$/i.test(product);
  if (!storageOnly && !price && !unlimited && previous.minimumPriceNaira === undefined && previous.maximumPriceNaira === undefined) return false;
  if (price) {
    const tokens = normalizedCategoryBrowseText(price.matchedText).split(" ");
    product = product.replace(new RegExp("(?<![a-z0-9])" + tokens.join("[.,\\s-]+") + "(?![a-z0-9])", "i"), " ");
  }
  if (unlimited) product = product.replace(/\b(?:at\s+)?(?:any price|no (?:price )?limit|no budget)\b/i, " ");
  product = product.replace(/\s+/g, " ").replace(/^[ ,;]+|[ ,;]+$/g, "");
  const prior = previous.productQuery;
  if (prior && (price || unlimited) && (!product || /^(?:make )?it$/i.test(product))) product = prior;
  const identity = (value: string) => normalizedCategoryBrowseText(value).replace(/^(?:an?|the) /, "");
  const refinement = prior && (identity(product) === identity(prior)
    || /^(?:it (?:in|with)|(?:in )?(?:size|colour|color))\b/i.test(product)
    || storageOnly);
  if (prior && storageOnly) {
    const size = product.replace(/^only /i, "");
    const storage = /\b\d+\s*(?:gb|tb)\b/i;
    product = storage.test(prior) ? prior.replace(storage, size) : prior + " " + size;
  }
  if (prior && refinement && /^it /i.test(product)) product = prior + product.slice(2);
  if (product) buyer.productQuery = product;
  else delete buyer.productQuery;
  const changedProduct = Boolean(prior && product && !refinement);
  if (unlimited || (changedProduct && price?.minimumPriceNaira === undefined)) delete buyer.minimumPriceNaira;
  if (unlimited || (changedProduct && price?.maximumPriceNaira === undefined)) delete buyer.maximumPriceNaira;
  return changedProduct;
}

function commerceSearchQuery(body: string | undefined, state: CommerceSessionState, metadata: ChatMetadata) {
  const query = buyerSearchQuery(body, state);
  const price = parseNigerianPriceConstraint(body ?? "") ?? parseNigerianPriceConstraint(metadata.buyerDiscovery?.query ?? "");
  return price?.maximumPriceNaira && price.maximumPriceNaira === state.buyer.maximumPriceNaira
    && /^(?:at most|maximum|up to|not more than)\b/i.test(price.matchedText)
    ? query?.replace(/\bunder (?=₦)/, "at most ") : query;
}

function isExplicitBuyerPriceLimitRemoval(body: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[’']/g, "'").replaceAll(/[^a-z0-9₦]+/g, " ").trim() ?? "";
  return /\bno limit\b/.test(value) || /\bany price\b(?:\s+(?:is|will be))?\s*(?:cool|fine|okay|ok|good|works?)?\b/.test(value)
    || /\b(?:no|without)(?:\s+(?:a|the|any))?\s+(?:budget|price limit|price range)\b/.test(value)
    || /\bprice (?:doesn'?t|does not) matter\b/.test(value)
    || /\b(?:ignore|remove|drop|forget)(?:\s+(?:the|my|that|previous|old))?\s+(?:budget|price|price limit|price range|range)\b/.test(value)
    || /\b(?:don'?t|do not) need\b[\s\S]{0,60}\b(?:budget|price|range|limit)\b/.test(value);
}

function isExplicitCategoryBrowseRequest(body: string): boolean {
  const value = normalizedCategoryBrowseText(body);
  return value === "shop products"
    || value === "find a product"
    || /^(?:(?:please|pls|abeg)\s+)?(?:(?:can|could|may)\s+i\s+)?(?:browse|show|see|view)(?:\s+me)?(?:\s+the)?\s+categories(?:\s+(?:then|please|pls|now))?$/.test(value);
}

function isSupportCaseStatusRequest(body: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim() ?? "";
  return value === "support status"
    || value === "case status"
    || value === "check support case"
    || value === "view support case";
}

function isSupportCaseUpdateRequest(body: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim() ?? "";
  return /^(?:support|case) update(?:\s+.+)?$/.test(value);
}

function isSupportContinueRequest(body: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim() ?? "";
  return value === "resume"
    || value === "continue with neo"
    || value === "continue current task"
    || value === "keep using neo";
}

async function personalSearchReply(tx: AppDatabase, event: WhatsAppInboundWebhookEvent, userId: string,
  want: NonNullable<ReturnType<typeof buyerWant>>, options: PersonalShoppingOptions) {
  const context = canonicalEntryFromVerifiedRoute(event.channelRoute, event.fromPhoneNumber, event.eventId);
  if (!context || !options.publicItemLink || !options.interestSite
    || (await resolveCanonicalParticipant(tx, context))?.userId !== userId) return;
  const { requirements, around } = want;
  const result = await browsePersonalItem(tx, context.tenantId, userId, {
    ...requirements, condition: requirements.condition ?? "any", priceCeiling: requirements.priceCeiling ?? null,
    location: requirements.location ?? (around ? { area: around, flexibility: "this_area" } : { area: "", flexibility: "anywhere" }),
  }, options.publicItemLink);
  if (!result) return;
  if (result === "partial") return "I couldn’t check every listing. Try a narrower search or save your request.";
  const { item, url } = result;
  const address = new URL(url);
  if (address.origin !== options.interestSite.origin || address.username || address.password || address.search || address.hash) return;
  const details = [item.name, item.storageGB && `${item.storageGB}GB`, item.condition, item.area, formatSellerNaira(item.priceKobo)];
  return `${details.filter(Boolean).join(" · ")}\nOpen the listing for details and available options.\n${url}`;
}

function personalListingIntent(body = "", managementEnabled: boolean) {
  const text = body.trim().replace(/\s+/g, " ").replace(/[.!?]+$/, "");
  if (/^(?:(?:actually|please|abeg)[, ]+)*(?:(?:can you )?help me sell|i (?:want to |wanna )?(?:start )?sell(?:ing)?|sell my|i wan sell)\b/i.test(text)) return "sell";
  if (!managementEnabled) return;
  if (/^(?:show (?:me )?|manage |view |open )?my (?:personal )?(?:listings?|items?(?: for sale)?)$/i.test(text)) return "list";
  if (/^(?:pause|resume|withdraw|edit|share|mark|change the price of) (?:my |this |the )?(?:listing|item|phone|it)(?: as sold| sold)?$/i.test(text)
    || /^(?:i don sell am|i(?:[’']ve| have)? sold (?:(?:my|the) (?:phone|item)|it)|(?:my |the )?(?:phone|item) is sold|go back to (?:the )?(?:phone|item) i wanted to sell)$/i.test(text)) return "manage";
}

// Routes without private draft capture still offer the separate owner form.
async function personalSaleGuidance(db: AppDatabase, event: WhatsAppInboundWebhookEvent, session: ChatSessionRecord | undefined, now: string,
  intent: ReturnType<typeof personalListingIntent>, ownerEntry?: (route: { tenantId: string; routeId: string }) => Promise<string | undefined>):
  Promise<{ body: string; prompt?: ChatMetadata["personalSalePrompt"] } | undefined> {
  if (event.forwarded || event.flowResponse || event.catalogOrder || event.referredProduct || event.location
    || hasSensitiveIdentityEvent(event) || isWithheldMessage(event.body) || !["text", "image", "audio"].includes(event.messageType)) return;
  const metadata = session && activeConversationMetadata(readChatMetadata(session), session.lastMessageAt, now);
  if (session && metadata && (session.state === "buyer_order_payment_pending" || awaitsTypedStepAnswer(session, metadata, now))) return;

  const prompt = metadata?.personalSalePrompt;
  const text = event.body?.trim() ?? "";
  if (event.messageType === "audio") return { prompt: "intent", body: "I can’t use voice notes for this. Please type what you want to buy or sell." };
  if (event.messageType === "image" && !text) return { prompt: "intent", body: "Do you want to buy or sell this item? Please type Buy or Sell." };
  if (prompt && /^cancel$/i.test(text)) return { body: "I’ve closed this prompt. Nothing was listed." };
  if (prompt === "intent" && /^buy$/i.test(text)) return { body: "What would you like to buy? Please type the item name." };
  if (intent === "manage" || intent === "list") {
    const entry = event.channelRoute && await ownerEntry?.(event.channelRoute);
    if (!entry && intent === "manage") return;
    return { body: entry
      ? `Sign in and choose your item under Your items. You can review a price change, pause, resume, withdraw or choose Mark as sold. Nothing changed in this chat.\n${entry}`
      : "Listing controls aren’t available here yet. Nothing changed." };
  }
  if (intent === "sell" && event.messageType === "text" && isStartProductDraftAction(text)) {
    const sender = await findUserByPhoneNumber(db, event.fromPhoneNumber);
    if (sender && await merchantForOwner(db, sender.id)) return;
  }
  if (intent === "sell" || (prompt && /^sell$/i.test(text))) {
    const entry = event.channelRoute && await ownerEntry?.(event.channelRoute);
    if (entry) return { prompt: "private", body: `Sign in to enter your item and upload photos separately for review. Nothing from this chat is copied or published.\n${entry}` };
    return { prompt: "private", body: "Personal listings aren’t available here yet. To prepare privately, check the item’s condition, faults and asking price." };
  }
  // Keep item descriptions out of the planner. A bare year isn't a price, and "used" can be a verb.
  const saleDetails = prompt === "private" && event.messageType === "text"
    && /\b(?:new|used|tokunbo|refurbished|condition)\b/i.test(text)
    // Allow a short spending phrase or network name between the amount and data/airtime.
    && !/\bused\s+(?:up\s+)?(?:₦|n(?:gn)?)?\s*\d[\d,.]*\s*(?:(?:[gm]b|naira|k)\s+)?(?:of|(?:(?:for|on|worth|to)\s+(?:[\w-]+\s+){0,3})?(?:data|airtime))\b/i.test(text)
    && /(?:₦|\bn(?:gn)?)\s*\d|\b(?!(?:19|20)\d{2}\b)\d{4,}\b|\b\d+(?:,\d{3})+\b|\b\d+(?:\.\d+)?(?:k|m|\s*naira)\b/i.test(text)
    && !/\b(?:buy|find|show me|order|search|track|rent|apartments?|flats?|bedrooms? houses?|looking for)\b|^show\b|\?/i.test(text)
    && !buyerWant(text) && !leavesSavedRequestPrompt(text);
  const bareAnswer = /^(?:yes|publish|confirm|edit)$|^(?:actually|correction)\b/i.test(text)
    && !(prompt === "private" && session && await askedBecauseUnclear(db, session.id, now));
  if (prompt === "private" && (saleDetails || event.messageType === "image" || bareAnswer)) {
    const entry = event.channelRoute && await ownerEntry?.(event.channelRoute);
    if (entry && saleDetails) return { prompt, body: `Nothing was listed. Sign in to enter the details for review or continue your draft. Chat details aren’t copied.\n${entry}` };
    if (entry) return { prompt, body: `Nothing was listed. Enter the details and photos separately on the site.\n${entry}` };
    return { prompt, body: "Nothing was listed. You’ll need to enter details and upload photos separately when the listing site is available." };
  }
}

function isSellerEntryRequest(body: string | undefined): boolean {
  return /^(?:sell on neo|connect existing shop|connect shop|start fresh|name shop|change shop name|rename shop)$/i.test(body?.trim() ?? "");
}

function isShopNameChangeRequest(body: string | undefined): boolean {
  return /^(?:name shop|change shop name|rename shop)$/i.test(body?.trim() ?? "");
}

function isShopNameChangeCancellation(body: string | undefined): boolean {
  return /^(?:cancel|cancel shop name|keep current name)$/i.test(body?.trim() ?? "");
}

function shopNameConfirmationActionId(confirmationId: string): string {
  return `confirm_shop_name:${confirmationId}`;
}

function isBoundShopNameConfirmation(body: string | undefined, metadata: SellerRegistrationMetadata): boolean {
  return Boolean(metadata.shopNameConfirmationId)
    && body?.trim() === shopNameConfirmationActionId(metadata.shopNameConfirmationId!);
}

function isInitialSellerEntryRequest(body: string | undefined): boolean {
  return /^sell on neo$/i.test(body?.trim() ?? "");
}

function isConnectExistingShopRequest(body: string | undefined): boolean {
  return /^(?:connect existing shop|connect shop)$/i.test(body?.trim() ?? "");
}

function isStartFreshShopRequest(body: string | undefined): boolean {
  return /^start fresh$/i.test(body?.trim() ?? "");
}

function selectedBuyerCategory(body: string): string | undefined {
  // A row picked from the live category list names a category that had something for sale when it was shown.
  const listed = parseCategoryBrowseRowId(body);
  if (listed) return listed;
  const value = normalizedCategoryBrowseText(stripNigerianPriceConstraint(body));
  const match = value.match(/^(?:browse\s+)?(fashion|beauty|food|gadgets?|home|deals)(?:\s+products?)?$/)
    ?? value.match(/^(?:(?:please|pls|abeg)\s+)?(?:(?:(?:i|we)\s+)?(?:need|want|wan|would like)(?:\s+to)?(?:\s+(?:buy|find|get))?|(?:(?:i|we)\s+)?(?:am|are|dey)\s+looking\s+for|looking\s+for|show me|find me)\s+(?:some\s+|any\s+)?(fashion|beauty|food|gadgets?|home|deals)(?:\s+(?:items?|products?|things?|options?))?$/);
  if (!match?.[1]) return undefined;
  if (match[1] === "deals") return "Group deals";
  const category = match[1] === "gadget" ? "gadgets" : match[1];
  return `${category[0]!.toUpperCase()}${category.slice(1)}`;
}

function isCheckoutRetryRequest(body: string): boolean {
  return /^(?:retry|continue|resume)(?:\s+(?:the|my))?\s+checkout$/i.test(body.trim());
}

function parsePendingCheckoutEditActionId(body: string | undefined): string | undefined {
  return body?.trim().match(/^edit_checkout:([0-9a-f-]{36})$/i)?.[1];
}

function isBuyerDiscoveryFlowRequest(body: string): boolean {
  return /^(?:show more|compare(?:\s+(?:options|offers|products))?|(?:change|edit)\s+filters|filter\s+results|view options)$/i.test(body.trim());
}

function normalizedCategoryBrowseText(body: string): string {
  const value = body.toLowerCase().replaceAll(/[’']/g, "'").replaceAll(/[^a-z0-9₦]+/g, " ").trim();
  return value;
}

async function buyerMessageMatchesCatalogue(db: AppDatabase, body: string | undefined): Promise<boolean> {
  const query = optional(body);
  return Boolean(query && (await searchPublishedProducts(db, query, 1)).length > 0);
}

function isBuyerProductImageRequest(body: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim() ?? "";
  return /\b(?:picture|photo|image)\b/.test(value) && /\b(?:my\s+)?(?:order|product|item|choice|selection|this|it)\b/.test(value);
}

function isContextualBuyerProductFollowUp(body: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[’']/g, "'").replaceAll(/[^a-z0-9₦]+/g, " ").trim() ?? "";
  if (!value) return false;
  if (isBuyerProductImageRequest(body)) return true;

  return /\b(?:this|that|these|those|it)\b/.test(value)
    || /\bthe\s+(?:one|item|product|shoe|dress|bag|phone|cloth|clothing|option)\b/.test(value)
    || /^(?:in\s+)?(?:size|colour|color)\b/.test(value)
    || /^(?:deliver(?:ed|y)?|send|ship)(?:\s+(?:it|this))?\s+to\b/.test(value)
    || /^(?:i\s+(?:want|need)|make\s+it|quantity)\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/.test(value);
}

function isCartSubmissionFollowUp(body: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim() ?? "";
  return /\b(?:sent|send|submitted|shared|added)\b[\s\S]{0,30}\bcart\b/.test(value)
    || /\bcart\b[\s\S]{0,30}\b(?:sent|submitted|shared|added)\b/.test(value);
}

function isExplicitConversationConfirmation(event: WhatsAppInboundWebhookEvent): boolean {
  return Boolean(parsePendingActionConfirmation(event.body) || parsePendingOrderRemedyConfirmation(event.body) || parsePendingPrivacyDeletionConfirmation(event.body));
}

function isPrivacyDeletionStatusRequest(body: string | undefined, sessionState: string | undefined): boolean {
  const value = body?.toLowerCase().replaceAll(/[^a-z0-9]+/g, " ").trim() ?? "";
  if (/^(?:view|check|track|show)(?: my)? (?:privacy|deletion)(?: request)? status$/.test(value)) return true;
  return value === "view status" && Boolean(sessionState?.startsWith("privacy_request_"));
}

function isUnsafePaymentMutationRequest(body: string): boolean {
  return body.split(/[.!?]/).some((part) => inOrder(part, /\b(?:confirm|mark)\b/i, /\bpayment\b/i)) && /\brefund\b/i.test(body);
}

function openAiConversationPlannerPayload(model: string, input: ConversationPlannerInput): Record<string, unknown> {
  return { model, input: conversationPlannerMessages(input), text: { format: plannerFormat(input) } };
}

export type PlannerFields = ReturnType<typeof plannerFormat>["schema"]["properties"];

function plannerFormat(input: ConversationPlannerInput) {
  const vocabulary = offeredVocabulary(plannerCapabilities(input));
  const photoShown = plannerCapabilities(input).includes("shown_photo");
  return {
        type: "json_schema",
        name: "neo_whatsapp_conversation_plan",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            // First, so the model decides whether it understood before it chooses anything.
            understood: { type: "boolean" },
            intent: { type: "string", enum: vocabulary.intents },
            roleContext: { type: "string", enum: CHAT_ROLE_CONTEXTS },
            confidence: { type: "number", minimum: 0, maximum: 1 },
            replyMode: { type: "string", enum: CONVERSATION_REPLY_MODES },
            action: { type: "string", enum: vocabulary.actions },
            selectionIndex: { type: "integer", minimum: 0, maximum: 10 },
            needsClarification: { type: "boolean" },
            clarificationQuestion: { type: "string" },
            language: { type: "string" },
            reason: { type: "string" },
            intents: {
              type: "array",
              minItems: 1,
              maxItems: 6,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  type: { type: "string", enum: vocabulary.decisions },
                  confidence: { type: "number", minimum: 0, maximum: 1 },
                },
                required: ["type", "confidence"],
              },
            },
            extractedEntities: {
              type: "object",
              additionalProperties: false,
              properties: {
                productQuery: { type: "string" },
                productId: { type: "string" },
                colour: { type: "string" },
                size: { type: "string" },
                quantity: { type: "integer", minimum: 0, maximum: 100 },
                location: { type: "string" },
                deliveryTiming: { type: "string" },
                minimumPriceNaira: { type: "integer", minimum: 0, maximum: 10000000000 },
                maximumPriceNaira: { type: "integer", minimum: 0, maximum: 10000000000 },
                orderReference: { type: "string" },
                otherWishes: { type: "string" },
                saveHome: { type: "string", enum: ["", "yes", "no"] },
                requestedVariants: {
                  type: "array",
                  maxItems: 10,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      size: { type: "string" },
                      colour: { type: "string" },
                      quantity: { type: "integer", minimum: 1, maximum: 100 },
                    },
                    required: ["size", "colour", "quantity"],
                  },
                },
              },
              required: ["productQuery", "productId", "colour", "size", "quantity", "location", "deliveryTiming", "minimumPriceNaira", "maximumPriceNaira", "orderReference", "otherWishes", "saveHome", "requestedVariants"],
            },
            proposedStateChanges: {
              type: "array",
              maxItems: 12,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  operation: { type: "string", enum: ["set", "add", "remove", "clear"] },
                  path: { type: "string", enum: CONVERSATION_STATE_PATHS },
                  value: { type: "string" },
                },
                required: ["operation", "path", "value"],
              },
            },
            requiredTools: { type: "array", maxItems: vocabulary.tools.length, items: { type: "string", enum: vocabulary.tools } },
            missingInformation: { type: "array", maxItems: 8, items: { type: "string" } },
            requiresConfirmation: { type: "boolean" },
            confirmationProvided: { type: "boolean" },
            responsePlan: { type: "string" },
            purpose: { type: "string", enum: vocabulary.purposes },
            openItem: { type: "string" },
            ...(photoShown ? { aboutPhoto: { type: "boolean" } } : {}),
            conversationalAct: { type: "string", enum: CONVERSATIONAL_ACTS },
            catalogueOverview: { type: "boolean" },
            semanticDelta: {
              type: ["object", "null"],
              additionalProperties: false,
              properties: {
                schemaVersion: { type: "string", enum: [SEMANTIC_TURN_DELTA_VERSION] },
                dialogueActs: { type: "array", minItems: 1, maxItems: 6, items: { type: "string", enum: ASSISTANT_DIALOGUE_ACTS } },
                goal: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    operation: { type: "string", enum: ASSISTANT_GOAL_OPERATIONS },
                    type: { type: "string", enum: vocabulary.goals },
                  },
                  required: ["operation", "type"],
                },
                constraints: {
                  type: "array",
                  maxItems: 12,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      kind: { type: "string", enum: ASSISTANT_CONSTRAINT_KINDS },
                      operation: { type: "string", enum: ASSISTANT_CONSTRAINT_OPERATIONS },
                      value: { type: ["string", "number", "null"] },
                      previousValue: { type: ["string", "number", "null"] },
                    },
                    required: ["kind", "operation", "value", "previousValue"],
                  },
                },
                reference: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    type: { type: "string", enum: ASSISTANT_REFERENCE_TYPES },
                    outcomeId: { type: ["string", "null"] },
                  },
                  required: ["type", "outcomeId"],
                },
                clarification: { type: "string", enum: ["proceed", "ask_one_targeted_question"] },
              },
              required: ["schemaVersion", "dialogueActs", "goal", "constraints", "reference", "clarification"],
            },
          },
          required: [
            "understood", "intent", "roleContext", "confidence", "replyMode", "action", "selectionIndex",
            "needsClarification", "clarificationQuestion", "language", "reason", "intents",
            "extractedEntities", "proposedStateChanges", "requiredTools", "missingInformation",
            "requiresConfirmation", "confirmationProvided", "responsePlan", "semanticDelta", "conversationalAct", "purpose", "openItem",
            "catalogueOverview", ...(photoShown ? ["aboutPhoto"] : []),
          ],
        },
  };
}

function conversationPlannerMessages(input: ConversationPlannerInput): Array<{ role: "system" | "user"; content: string }> {
  return [
    { role: "system", content: plannerInstructions(plannerCapabilities(input)) },
    {
      role: "user",
      content: JSON.stringify({
        message: input.body ?? "",
        messageType: input.messageType,
        mediaUrl: input.mediaUrl,
        session: input.session ?? null,
        openItems: input.openItems ?? [],
        neoAsked: input.neoAsked ?? "",
        neoCapabilities: input.capabilities ?? [],
        requiredOutput: {
          understood: "false when you cannot tell what the person wants; then clarificationQuestion asks them",
          intent: "allowed intent",
          roleContext: "allowed role context",
          confidence: "number from 0 to 1",
          replyMode: "allowed reply mode",
          action: "allowed action",
          selectionIndex: "integer from 0 to 10",
          needsClarification: "boolean",
          clarificationQuestion: "string",
          language: "pcm when the latest message is written in Nigerian Pidgin, otherwise en-NG; it describes the message, not the reply",
          reason: "string",
          intents: "one or more {type, confidence} decisions",
          extractedEntities: "product, variant, quantity, location, delivery timing, naira minimum/maximum price bounds, order reference, and every requested size/colour combination supplied by the user; empty strings, zeroes, or empty arrays when absent. With purpose start_home or change_home, only what they now want for that home: location is the area, or both with “or” between them when they name two areas (a comma only joins an area and its city); size is the kind of home, such as two bedroom flat; maximumPriceNaira is the most they will pay for a year, in full, also when they add to the limit openItems shows (twelve times an amount they give per month); otherWishes is anything else they want in that home, such as a balcony, and is empty with every other purpose. With any purpose, saveHome says whether they want the home they ask about to be saved: no when they say, in any words, that Neo should not save or keep it, yes when they ask Neo to save it, also after an earlier no, and empty when they do not say (saving money, keeping a flat or a place they live in is not about this). Leave out a place or amount they reject, only mention, or say about someone else or another home",
          proposedStateChanges: "validated set/add/remove/clear operations on allowed state paths",
          requiredTools: "only the backend tools this turn needs",
          missingInformation: "only details that block the next safe action",
          requiresConfirmation: "boolean for consequential actions",
          confirmationProvided: "boolean; true only when the latest user message explicitly confirms the consequential action",
          responsePlan: "short factual reply plan after tool results",
          purpose: "Use start_home when they want to find a home to rent, for themselves or someone they help, and openItems does not show that home yet, however they put it, and with or without an area, size or rent, or answer that they want to rent (buying, selling, a short stay, a question about prices and a remark about a home someone else has are not start_home), resume_home when openItems shows a home and they return to it now, or ask whether there is anything new for it, whether it is saved or whether its alerts are on (a question about a home Neo showed or about renting in general is not resume_home), leave_home when they want to leave a rental search for another time and ask for nothing else, such as a reminder (stopping or pausing alerts is not leave_home), change_home when openItems shows a home and they say what area, size or rent they want for it now, however they put it, including as an answer to what Neo is waiting for or only to say that it should not be saved (ending the search is not change_home), stop_home when openItems shows a home and they no longer want Neo to look for it or message them about it, whatever the reason, such as having found a place or staying where they are (leaving it for another time is leave_home, and taking back only a change they asked for is not stop_home), request_home_alert when they want to hear about rentals that turn up later, however they put it, including a yes to Neo’s offer to keep looking, request_reminder for a timed reminder, unclear_action for an unresolved request to change a saved activity or arrange future contact, unproven_payment when they ask Neo to confirm, approve, mark or record a payment or order that they say did not happen or cannot show, or ask whether Neo would. Someone who says they paid and wants it checked is not unproven_payment. Use answer for advice, any other status, quoted text and all other turns. Never infer confirmation from a purpose.",
          openItem: "id of the openItems entry the message is about, or an empty string when it is about none of them or you cannot tell. Words about another home than the ones openItems shows, such as one for their mother as well, are about none of them. When Neo waits to hear which home a change is for, the id of the home they choose",
          conversationalAct: "about_neo for questions about Neo itself, chat for any other conversation that is not a task (including questions about the user themself), closing when the user is wrapping up, otherwise none; with buyer_discovery, about_neo or chat when the buying message also asks a question the search will not answer",
          catalogueOverview: "true when a buyer wants to see what is on Neo in general without naming a product or category",
        },
      }),
    },
  ];
}

function elapsedMilliseconds(startedAt: number): number {
  return Math.max(0, Math.round((performance.now() - startedAt) * 1_000) / 1_000);
}

function positiveNaira(value: number | undefined): number | undefined {
  const integer = positiveInteger(value);
  return integer !== undefined && integer <= 10_000_000_000 ? integer : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function normalizeOutboundMessage(session: ChatSessionRecord, message: WhatsAppOutboundMessageContent): WhatsAppOutboundMessage {
  const outboundMessage =
    typeof message === "string"
      ? { ...defaultInteractiveMessage(message), toPhoneNumber: session.phoneNumber }
      : { ...message, toPhoneNumber: session.phoneNumber };

  requireMessageContent(outboundMessage.body, outboundMessage.mediaUrl, outboundMessage.interactive, outboundMessage.location);
  return outboundMessage;
}

// A plain reply stays plain text. Buttons appear only where a handler builds them for a choice that is actually pending.
function defaultInteractiveMessage(body: string): Omit<WhatsAppOutboundMessage, "toPhoneNumber"> {
  return textInputPrompt(body) as Omit<WhatsAppOutboundMessage, "toPhoneNumber">;
}

function nullable(value: string | undefined): string | null {
  return optional(value) ?? null;
}

function digits(value: string | undefined): string {
  return value?.replace(/\D/g, "") ?? "";
}

function generateMockCatalogueDraft(input: Parameters<CatalogueAiProvider["generateProductDraft"]>[0]): CatalogueDraft {
  const text = optional(input.body) ?? "";
  const price = parseNairaMinor(text);
  const stock = parseStock(text);

  if (price === undefined || stock === undefined) {
    throw new Error("Product price and stock are required.");
  }

  const title = productTitle(text) ?? (input.messageType === "image" ? "Photo Product" : undefined);

  if (!title) {
    throw new Error("Product title is required.");
  }

  return {
    title,
    category: guessProductCategory(text, input.merchant.category),
    description: text || `Created from WhatsApp ${input.messageType}.`,
    price,
    stock,
    imageUrl: input.messageType === "image" ? optional(input.mediaUrl) : undefined,
  };
}

function parseNairaMinor(text: string): number | undefined {
  const match = nairaPriceMatch(text);
  if (!match) return undefined;
  const amount = Number(match.amount.replaceAll(",", ""));
  const multiplier = match.suffix?.toLowerCase() === "k" || match.suffix?.toLowerCase() === "thousand"
    ? 1_000
    : match.suffix?.toLowerCase() === "m" || match.suffix?.toLowerCase() === "million"
      ? 1_000_000
      : 1;
  return Number.isFinite(amount) ? Math.round(amount * multiplier * 100) : undefined;
}

function parseStock(text: string): number | undefined {
  return stockQuantityMatch(text)?.quantity;
}

function productTitle(text: string): string | undefined {
  const labelled = text.match(/\b(?:product\s+name|item\s+name|name)\s*(?:is|:|=|-)\s*([^,;]+?)(?=(?<!\s)\s+(?:price|stock|quantity|qty)\b|\s(?:price|stock|quantity|qty)\b(?<=(?:is|[:=-])\s{2,}[a-z]+)|$)/i)?.[1];
  if (labelled) {
    const cleanedLabel = labelled.replace(/^[\s,:;.!?-]+|(?<![\s,:;.!?-])[\s,:;.!?-]+$/g, "").trim();
    if (cleanedLabel) return titleCase(cleanedLabel.split(" ").slice(0, 12).join(" "));
  }

  const price = nairaPriceMatch(text);
  const stock = stockQuantityMatch(text);
  const withoutPrice = price ? text.replace(price.raw, " ") : text;
  const cleaned = (stock ? withoutPrice.replace(stock.raw, " ") : withoutPrice)
    .replace(/\b(?:stock|quantity|qty)\s*(?:(?:is|:|=|-)\s*)?[1-9][0-9]*\b/gi, " ")
    .replace(/\b[1-9][0-9]*\s*(?:(?:pieces?|pcs?|packs?|units?|items?|bottles?|bags?|pairs?|sets?|cartons?|boxes?)(?:\s+available)?|available|in stock|stock)\b/gi, " ")
    .replace(/\b(?:price|cost)\s*(?:is|:|=|-)?\s*/gi, " ")
    .replace(/\b(?:sells?|selling|goes?)\s+for\b/gi, " ")
    .replace(/^\s*(?:product\s+name|item\s+name|name)\s*(?:is|:|=|-)?\s*/i, "")
    .replace(/^\s*(?:please\s+)?(?:add|list|upload|create|post)\s+(?:(?:this|a|the)\s+)?(?:(?:product|item)\s*)?:?\s*/i, "")
    .replace(/^\s*(?:of|for)\s+/i, "")
    .replace(/(?<!\s)\s+to\s+my\s+(?:store|shop)\b/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,:;.!?]+|(?<![\s,:;.!?])[\s,:;.!?]+$/g, "")
    .trim();

  return cleaned ? titleCase(cleaned.split(" ").slice(0, 12).join(" ")) : undefined;
}

function stockQuantityMatch(text: string): { raw: string; quantity: number } | undefined {
  const count = "(?:[1-9][0-9]*|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?)";
  const patterns = [
    new RegExp(`\\b(?:stock|quantity|qty)\\s*(?:(?:is|:|=|-)\\s*)?(${count})\\b`, "i"),
    new RegExp(`\\b(${count})\\s*(?:(?:pieces?|pcs?|packs?|units?|items?|bottles?|bags?|pairs?|sets?|cartons?|boxes?)(?:\\s+available)?|available|in stock|stock)\\b`, "i"),
    new RegExp(`,\\s*(${count})\\s+[a-z][a-z-]*\\s*(?:[.!]\\s*)?$`, "i"),
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    const quantity = match?.[1] ? positiveCount(match[1]) : undefined;
    if (match && quantity !== undefined) return { raw: match[0], quantity };
  }

  return undefined;
}

function positiveCount(value: string): number | undefined {
  if (/^[1-9][0-9]*$/.test(value)) return Number(value);
  const normalized = value.toLowerCase().replaceAll("-", " ").trim();
  const values: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  };
  if (values[normalized]) return values[normalized];
  const compound = normalized.match(/^twenty\s+(one|two|three|four|five|six|seven|eight|nine)$/);
  return compound?.[1] ? 20 + (values[compound[1]] ?? 0) : undefined;
}

function nairaPriceMatch(text: string): { raw: string; amount: string; suffix?: string } | undefined {
  const patterns = [
    /\b(?:price|cost)\s*(?:(?:is|:|=|-)\s*)?(?:(?:₦|#|ngn\b|\bn(?=\s*[0-9]))\s*)?([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(k|m|thousand|million)?\b/i,
    /(?:₦|#|ngn\b|\bn(?=\s*[0-9]))\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(k|m|thousand|million)?\b/i,
    /\b(?=[0-9])(?:(?<![0-9],*)|(?<=[a-z_][0-9]+,+))([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(k|m|thousand|million|naira|ngn)\b/i,
    /\b([1-9][0-9,]{3,})(?:\.[0-9]{1,2})?\b/,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match?.[1]) continue;
    const suffix = match[2] && !/^(?:naira|ngn)$/i.test(match[2]) ? match[2] : undefined;
    return { raw: match[0], amount: match[1], suffix };
  }

  return undefined;
}

function productDraftRecoveryPrompt(event: Pick<WhatsAppInboundWebhookEvent, "body" | "messageType">): string {
  const text = optional(event.body) ?? "";
  const missing = [
    !productTitle(text) && event.messageType !== "image" ? "product name" : undefined,
    parseNairaMinor(text) === undefined ? "price" : undefined,
    parseStock(text) === undefined ? "stock quantity" : undefined,
  ].filter((value): value is string => Boolean(value));

  return missing.length > 0
    ? `I still need the ${humanList(missing)}. Send the missing ${missing.length === 1 ? "detail" : "details"} in one message.`
    : "I couldn't read those product details. Please resend the product name, price, and stock in one message.";
}

function humanList(values: string[]): string {
  if (values.length < 2) return values[0] ?? "details";
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

function titleCase(value: string): string {
  return value.replace(/(^|\s)\p{L}/gu, (letter) => letter.toUpperCase());
}

function sentenceCase(value: string): string {
  return value ? `${value[0]!.toUpperCase()}${value.slice(1)}` : value;
}

function statusLabel(value: string): string {
  if (value === "awaiting_payment" || value === "payment_pending") return "Awaiting payment";
  const normalized = value.replace(/_/g, " ");
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function guessProductCategory(text: string, fallback: string): string {
  const lower = text.toLowerCase();

  if (/\b(dress|shirt|shoe|loafers?|bag|handbag|ankara|fashion|linen|co-?ord)\b/.test(lower)) return "fashion";
  if (/\b(wig|cream|skincare|makeup|beauty|perfume)\b/.test(lower)) return "beauty";
  if (/\b(phone|speaker|charger|laptop|gadget)\b/.test(lower)) return "gadgets";
  if (/\b(rice|cake|food|snack|soup)\b/.test(lower)) return "food";
  if (/\b(chair|table|home|bedding)\b/.test(lower)) return "home";
  return fallback;
}

function isProductPublishRequest(answer: string | undefined): boolean {
  return /^(publish|post it|list it)$/i.test(answer ?? "");
}

function isProductPublicationActionPayload(answer: string | undefined): boolean {
  return /^(?:confirm|cancel)_publish:/i.test(answer ?? "");
}

function hasBoundProductPublishConfirmation(draft: ProductCreationMetadata): boolean {
  return Boolean(draft.checkpointId && draft.publishConfirmationFor?.trim());
}

function productPublicationToken(answer: string | undefined): string | undefined {
  return isProductPublicationActionPayload(answer) ? answer!.slice(answer!.indexOf(":") + 1) : undefined;
}

function productPublishConfirmationId(confirmationToken: string): string {
  return `confirm_publish:${confirmationToken}`;
}

function productPublishCancellationId(confirmationToken: string): string {
  return `cancel_publish:${confirmationToken}`;
}

function isBoundProductPublishConfirmation(answer: string | undefined, draft: ProductCreationMetadata): boolean {
  return hasBoundProductPublishConfirmation(draft)
    && answer === productPublishConfirmationId(required(draft.publishConfirmationFor, "Product publication confirmation"));
}

function isBoundProductPublishCancellation(answer: string | undefined, draft: ProductCreationMetadata): boolean {
  return hasBoundProductPublishConfirmation(draft)
    && answer === productPublishCancellationId(required(draft.publishConfirmationFor, "Product publication confirmation"));
}

function clearProductPublishConfirmation(draft: ProductCreationMetadata): ProductCreationMetadata {
  const { publishConfirmationFor: _publishConfirmationFor, ...rest } = draft;
  return rest;
}

function isEditProductDraft(answer: string | undefined): boolean {
  return /^(edit|edit details|change|correct)$/i.test(answer ?? "");
}

function isKeepProductDraft(answer: string | undefined): boolean {
  return /^(keep as draft|save draft|save and exit)$/i.test(answer ?? "");
}

function isReviewProductDraft(answer: string | undefined): boolean {
  return /^(?:review|review draft|done)$/i.test(answer ?? "");
}

function isAddProductPhoto(answer: string | undefined): boolean {
  return /^(?:add|attach|replace)(?: this)? photo$/i.test(answer ?? "");
}

function isContinueWithoutProductPhoto(answer: string | undefined): boolean {
  return /^continue without photo$/i.test(answer ?? "");
}

function isUseProductPhoto(answer: string | undefined): boolean {
  return /^use this photo$/i.test(answer ?? "");
}

function isRemoveProductPhoto(answer: string | undefined): boolean {
  return /^(?:remove|remove photo)$/i.test(answer ?? "");
}

function requireProductCreationDraft(draft: ProductCreationMetadata): ProductCreationMetadata & {
  title: string;
  category: string;
  description: string;
  price: number;
  stock: number;
  checkpointId: string;
} {
  return {
    ...draft,
    title: required(draft.title, "Product title"),
    category: required(draft.category, "Product category"),
    description: required(draft.description, "Product description"),
    price: requiredNumber(draft.price, "Product price"),
    stock: requiredNumber(draft.stock, "Product stock"),
    checkpointId: required(draft.checkpointId, "Product draft checkpoint"),
  };
}

function requiredNumber(value: number | undefined, label: string): number {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} is required.`);
  }

  return value;
}

function formatNaira(amountMinor: number): string {
  return `NGN ${(amountMinor / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatSellerNaira(amountMinor: number): string {
  return `₦${(amountMinor / 100).toLocaleString("en-NG", { minimumFractionDigits: amountMinor % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

const CATALOGUE_OVERVIEW_CATEGORY_LIMIT = 8;
const CATALOGUE_OVERVIEW_TITLE_LIMIT = 60;
const CANCEL_LISTING = /^cancel listing[.?!]*$/i;

/**
 * States whose next typed message is the answer to the step: an address, a detail, a confirmation, a claim, evidence or a
 * required choice. Paying happens outside the chat, so an order awaiting payment does not wait on a typed answer.
 */
const TYPED_STEP_STATES = /(?:_confirmation_pending|_address_pending|_details_pending|_payment_method_pending|_collect_details|_claim_pending|_evidence_pending|_required)$/;

/** True while the chat is waiting on a typed answer; a step left idle past the conversation timeout no longer is. */
function awaitsTypedStepAnswer(session: ChatSessionRecord, metadata: ChatMetadata, now: string): boolean {
  return (TYPED_STEP_STATES.test(session.state) && !isInactiveConversation(session.lastMessageAt, now))
    || Boolean(metadata.sellerRegistration && metadata.sellerRegistration.step !== "completed")
    || Boolean(metadata.productCreation && metadata.productCreation.step !== "completed")
    || Boolean(metadata.buyerReturn && metadata.buyerReturn.step !== "submitted");
}

/** States in which no workflow is waiting on the buyer, so browsing may replace the shown results. */
const BUYER_BROWSE_IDLE_STATES = new Set([
  "new",
  "identified",
  "clarification_needed",
  "buyer_discovery_intent",
  "buyer_discovery_clarification",
  "buyer_discovery_search",
  "buyer_discovery_results",
  "buyer_discovery_no_results",
  "buyer_discovery_tool_unavailable",
  // Finished work leaves nothing waiting on the buyer.
  "buyer_goal_completed",
  "buyer_goal_abandoned",
  "buyer_order_cancelled",
]);

/** True when nothing is bound to the buyer's discovery: no selected product, cart, checkout, address step, order or payment. */
function isIdleForBuyerBrowse(state: string, metadata: ChatMetadata): boolean {
  const discovery = metadata.buyerDiscovery;
  return BUYER_BROWSE_IDLE_STATES.has(state) && (!discovery || (discovery.step === "results"
    && !discovery.selectedVariantId && !discovery.pendingActionId && !discovery.checkoutDraftActionId && !discovery.pendingCatalogOrder
    && !discovery.mixedCartRecovery && !discovery.pendingGroupDealCode && !discovery.pendingLocation && !discovery.orderId && !discovery.paymentId));
}

/**
 * What is listed on Neo right now, from sellable records only: category counts and a few products at their real prices.
 * Highlights are numbered only when they were saved as the buyer's options, so a number always picks what was shown.
 */
export function catalogueOverviewBody(overview: CatalogueOverview, options: { selectable: boolean }): string {
  if (!overview.productCount) {
    return "Nothing is listed for sale on Neo right now, so there’s nothing I can show you yet. If you name something you’re looking for, I’ll search for it.";
  }
  const shownCategories = overview.categories.slice(0, CATALOGUE_OVERVIEW_CATEGORY_LIMIT);
  const hiddenCategories = overview.categories.length - shownCategories.length;
  const count = (value: number, singular: string, plural: string) => `${value} ${value === 1 ? singular : plural}`;
  const title = (value: string) => {
    const characters = Array.from(value.replace(/\s+/g, " ").trim());
    return characters.length > CATALOGUE_OVERVIEW_TITLE_LIMIT ? `${characters.slice(0, CATALOGUE_OVERVIEW_TITLE_LIMIT - 1).join("").trimEnd()}…` : characters.join("");
  };
  const numbered = options.selectable && overview.highlights.length > 0;
  return [
    `Here’s what’s on Neo right now: ${count(overview.productCount, "product", "products")} across ${count(overview.categories.length, "category", "categories")}.`,
    "",
    ...shownCategories.map((category) => `• ${category.name}: ${count(category.productCount, "item", "items")}`),
    ...(hiddenCategories > 0 ? [`• and ${count(hiddenCategories, "more category", "more categories")}`] : []),
    ...(overview.highlights.length
      ? ["", "A few to start with:", ...overview.highlights.map((item, index) => `${numbered ? `${index + 1}.` : "•"} ${title(item.product.title)}: ${formatNaira(item.variant.price)} from ${buyerFacingStoreName(item.storeName)}`)]
      : []),
    "",
    numbered
      ? "Reply with a number to look closer, or name a category or anything else you fancy."
      : "Name a category or anything you fancy and I’ll pull up the options.",
  ].join("\n");
}

/** A WhatsApp list holds at most ten rows; one is kept for group deals. */
const CATEGORY_BROWSE_ROW_LIMIT = 9;
/** WhatsApp cuts a list row title at 24 characters. */
const CATEGORY_ROW_TITLE_LIMIT = 24;
/** A picked category row comes back as this prefix and the category name, which is then searched like a typed category. */
const CATEGORY_ROW_ID_PREFIX = "category:";
/** WhatsApp list row IDs are at most 200 characters, prefix included. Emitter and parser share this contract. */
const CATEGORY_ROW_ID_MAX_LENGTH = 200;
const CATEGORY_ROW_NAME_MAX_LENGTH = CATEGORY_ROW_ID_MAX_LENGTH - CATEGORY_ROW_ID_PREFIX.length;
const NOTHING_LISTED = "Nothing is listed for sale on Neo right now, so there are no categories to show yet. If you name something you’re looking for, I’ll search for it.";

function categoryBrowseRowId(name: string): string {
  const bounded = name.trim().slice(0, CATEGORY_ROW_NAME_MAX_LENGTH).replace(/[\uD800-\uDBFF]$/, "").trim();
  return `${CATEGORY_ROW_ID_PREFIX}${bounded}`;
}

function parseCategoryBrowseRowId(body: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed.length > CATEGORY_ROW_ID_MAX_LENGTH || !trimmed.toLowerCase().startsWith(CATEGORY_ROW_ID_PREFIX)) return undefined;
  return trimmed.slice(CATEGORY_ROW_ID_PREFIX.length).trim() || undefined;
}

/** What is sellable right now, by category, for the category menu. */
async function listedCatalogue(db: AppDatabase, now: string): Promise<CatalogueOverview> {
  return await catalogueOverview(db, { now, highlightLimit: 0 });
}

/**
 * The categories that actually have something for sale, each with its live count, largest first, plus group deals.
 * With nothing listed there is nothing to choose from: the given text is sent as it is, or else a plain notice. Callers
 * that record a composition decide from the same catalogue whether a menu is offered, so the record matches the send.
 */
function categoryBrowseMessage(overview: CatalogueOverview, body?: string): WhatsAppOutboundMessageContent {
  if (!overview.productCount) return textInputPrompt(body ?? NOTHING_LISTED);
  const shown = overview.categories.slice(0, CATEGORY_BROWSE_ROW_LIMIT);
  const hidden = overview.categories.length - shown.length;
  const text = body ?? [
    `Here’s what’s on Neo right now, by category: ${overview.productCount} ${overview.productCount === 1 ? "product" : "products"} in all.`,
    hidden > 0 ? `Pick one of the biggest below, or type any category or product.` : "Pick a category, or type what you’re looking for.",
  ].join(" ");
  return interactiveList(text, "Browse categories", [
    {
      title: "Shop by category",
      rows: [
        ...shown.map((category) => ({
          id: categoryBrowseRowId(category.name),
          title: truncateRowTitle(category.name),
          description: `${category.productCount} ${category.productCount === 1 ? "item" : "items"} for sale`,
        })),
        { id: "Deals", title: "Deals", description: "See active group deals" },
      ],
    },
  ]);
}

const CATEGORY_BROWSE_OFFER_PURPOSE = "commerce:discovery:browse-categories";
const CATEGORY_BROWSE_VERSION = "1";
/** Marks a control id as ours, so a tap on a retired list is recognised after its offer is gone. */
const CATEGORY_BROWSE_OFFER_ID_PREFIX = "cbrowse-";
const CATEGORY_BROWSE_OFFER_TTL_MS = 15 * 60_000;

/** The same categories the plain menu offers: those with something listed, then group deals. */
function categoryBrowseInteraction(overview: CatalogueOverview, scope: InteractionScope, expiresAt: string): Interaction | undefined {
  const menu = categoryBrowseMessage(overview);
  if (typeof menu === "string" || menu.messageType !== "interactive" || menu.interactive?.type !== "list") return undefined;
  const rows = menu.interactive.sections.flatMap((section) => section.rows);
  const choices: InteractionChoice[] = rows.map((row, index) => ({
    key: `category-${index + 1}`,
    label: row.title,
    description: row.description,
    action: { id: CATEGORY_BROWSE_OFFER_PURPOSE, args: { reply: row.id } },
    effect: "read",
  }));
  return {
    version: CATEGORY_BROWSE_VERSION,
    purpose: CATEGORY_BROWSE_OFFER_PURPOSE,
    body: menu.body ?? "Pick a category, or type what you’re looking for.",
    choices,
    scope,
    expiresAt,
  };
}

/** Renders the category browse list through the engine and returns the payload plus the offer to store. */
function renderCategoryBrowseOffer(session: ChatSessionRecord, overview: CatalogueOverview, sourceEventId: string, now: string): { content: WhatsAppOutboundMessageContent; offer: PresentationOffer } | undefined {
  const scope: InteractionScope = { participant: session.id, workspace: "neo", goal: CATEGORY_BROWSE_OFFER_PURPOSE };
  const expiresAt = new Date(Date.parse(now) + CATEGORY_BROWSE_OFFER_TTL_MS).toISOString();
  const offerId = `${CATEGORY_BROWSE_OFFER_ID_PREFIX}${createHash("sha256").update(`${session.id}:${sourceEventId}`).digest("hex").slice(0, 32)}`;
  const interaction = categoryBrowseInteraction(overview, scope, expiresAt);
  if (!interaction) return undefined;
  const rendered = renderPresentation(interaction, DEFAULT_PRESENTATION_ROUTE_CAPABILITIES, {
    deliveryEligibility: { mode: "in_session" },
    offerId,
    now,
    listButtonText: "Browse categories",
  });
  if (rendered.status !== "rendered") return undefined;
  const content: WhatsAppOutboundMessageContent = rendered.payload.messageType === "interactive" && rendered.payload.body === undefined && rendered.payload.interactive?.body
    ? { ...rendered.payload, body: rendered.payload.interactive.body }
    : rendered.payload;
  return { content, offer: rendered.offer };
}

/** What each inbound turn's transaction sends to its own chat; the bound offer is stored when the turn commits. */
type TurnChoices = { sessionId?: string; eventId: string; sends: number; sent?: { offer: PresentationOffer; messageId: string }; messageIds: string[] };
const choicesByTurn = new AsyncLocalStorage<TurnChoices>();
const STALE_CHOICE_REPLY = "That option is out of date, so I did not change anything. Ask again for a fresh one, or type what you want to do.";

type TurnChoice =
  | { kind: "matched"; reply: string; label: string; controlId: string; offerId: string; tapped: boolean; retire: boolean; orderCard: boolean }
  | { kind: "stale_tap" | "repeat_tap" | "repeat_publication" | "stale_publication" | "held_tap"; label: string }
  | { kind: "expired_order_card"; label: string; orderId: string }
  | { kind: "none" };

/**
 * A tap on a bound row or button resolves only while the records it was shown for are still the current ones.
 * A typed exact label also needs that message to be the latest thing Neo said.
 */
async function resolveTurnChoice(
  db: AppDatabase,
  session: ChatSessionRecord | undefined,
  event: WhatsAppInboundWebhookEvent,
  now: string,
): Promise<TurnChoice> {
  const body = event.body?.trim() ?? "";
  const tapped = isBoundControlId(body);
  const metadata = session ? readChatMetadata(session) : undefined;
  const presentation = metadata?.presentation;
  const current = presentation?.choiceOffer;
  const publicationToken = productPublicationToken(body);
  if (!tapped && !publicationToken && (!current || event.messageType !== "text")) return { kind: "none" };

  const offers = [current, presentation?.heldChoiceOffer].filter((offer): offer is PresentationOffer => Boolean(offer));
  const last = presentation?.lastChoiceTap;
  const label = (tapped ? tappedLabel(offers, body) ?? (last?.controlId === body ? last.label : undefined) : body) ?? "An earlier option";
  // While support holds the conversation, the normal paused path handles the message.
  if (session && (session.automationStatus === "paused" || (await openSupportCaseForSession(db, session.id))?.automationScope === "conversation")) {
    return tapped ? { kind: "held_tap", label } : { kind: "none" };
  }
  // A publication card acts only on the draft it was shown for. Without one it is never read as an answer or a search.
  if (session && publicationToken) {
    const label = /^confirm/i.test(body) ? "Confirm publish" : "Cancel";
    if (presentation?.lastPublication?.confirmation === publicationToken) return { kind: "repeat_publication", label };
    return metadata?.productCreation?.step === "confirm" ? { kind: "none" } : { kind: "stale_publication", label };
  }
  // The same tap again with nothing in between: it was already acted on.
  if (tapped && session && last?.controlId === body && last.stateVersion === session.stateVersion
      && Date.parse(now) - Date.parse(last.at) < ACTIVE_CONVERSATION_TTL_MS) {
    return { kind: "repeat_tap", label };
  }

  const offer = tapped
    ? offers.find((item) => item.offerId === offerIdFromControlId(body))
    : await isLatestReply(db, session!.id, presentation?.choiceMessageId) ? current : undefined;
  const choice = session && metadata && offer ? resolveBoundChoice(offer, { sessionId: session.id, metadata, body, now }) : undefined;
  if (choice?.status === "resolved" && choice.reply.startsWith("photo:")
      && (event.forwarded || (choice.tapped && event.messageType !== "interactive"))) return { kind: "stale_tap", label };
  // Typing “Identify item” is not a tap, and not a short request for the photo as “Find similar” is.
  if (choice?.status === "resolved" && !choice.tapped && choice.reply === "photo:Identify item") return { kind: "none" };
  // Delivery and saved request controls act on the chat's own tap only: typed titles stay ordinary words and commands, and a
  // forwarded tap changes nothing.
  if (choice?.status === "resolved" && TAP_ONLY_REPLY.test(choice.reply)) {
    if (!choice.tapped) return { kind: "none" };
    if (event.forwarded) return { kind: "stale_tap", label };
  }
  if (choice?.status === "resolved") {
    return { kind: "matched", reply: choice.reply, label, controlId: body, offerId: offer!.offerId, tapped: choice.tapped, retire: choice.retire, orderCard: choice.orderCard };
  }
  if (choice?.status === "expired_order_card") return { kind: "expired_order_card", label, orderId: choice.orderId };
  return tapped ? { kind: "stale_tap", label } : { kind: "none" };
}

/** A reply to a tap that runs no turn. `supersedes` lets it replace any reply still waiting to be delivered. */
type TapReply = { outboundMessage?: MessageEventRecord; supersedes: boolean };

async function sendOutOfDateReply(db: AppDatabase, session: ChatSessionRecord, provider: WhatsAppProvider, body: string, now: string): Promise<TapReply> {
  return { outboundMessage: await insertOutboundWhatsAppMessage(db, session, provider, textInputPrompt(body), now), supersedes: true };
}

/** A sent reply's delivery state, and what is needed to send it again. */
async function readSentReply(db: AppDatabase, messageId: string): Promise<{ pending: boolean; content?: WhatsAppOutboundMessageContent }> {
  const row = await db.queryOne<{ raw_payload: string | null }>("SELECT raw_payload FROM message_events WHERE id = $1", [messageId]);
  const raw = row?.raw_payload ? JSON.parse(row.raw_payload) as Partial<WhatsAppOutboundMessagePayload> & { commandId?: string } : undefined;
  if (raw?.commandId) {
    const command = await getOutboxCommand<WhatsAppSendCommandPayload>(db, raw.commandId);
    // Erasure empties the payload, so an erased reply has nothing to send again.
    const { message, failureFallback } = command.payload;
    if (!message) return { pending: false };
    const { toPhoneNumber, channelAddress, commandContext, ...content } = message;
    return {
      pending: ["pending", "processing", "retry"].includes(command.status),
      content: { ...content, ...(failureFallback ? { deliveryFailureFallback: failureFallback } : {}) },
    };
  }
  // Direct delivery is local only; the mock provider echoes the message back.
  if (!raw?.messageType) return { pending: false };
  const { messageType, body, mediaUrl, fileName, location, interactive } = raw;
  return { pending: false, content: { messageType, body, mediaUrl, fileName, location, interactive } };
}

/**
 * Says why a current sale button does not act while another step waits. That step, its question and the sale stay as they were.
 * The notice belongs to the turn that asked, so a question still being sent arrives first and neither replaces the other.
 */
async function sendSaleHeldReply(db: AppDatabase, session: ChatSessionRecord, provider: WhatsAppProvider, now: string): Promise<TapReply> {
  return { supersedes: false, outboundMessage: await insertOutboundWhatsAppMessage(db, session, provider, {
    messageType: "text",
    body: "Something else here is waiting for you first. Finish or cancel it, then tap this again. Nothing changed, and your sale is still open.",
    alongsideEventId: session.latestProcessedEventId }, now) };
}

/** What the order's card shows now: status, payment, shipment, quote and next action. */
async function orderCardDigest(db: AppDatabase, orderId: string): Promise<string> {
  const order = await getOrder(db, orderId);
  const card = await sellerOrderDetailMessage(db, await getMerchant(db, order.merchantId), order);
  return createHash("sha256").update(JSON.stringify(card)).digest("hex");
}

/**
 * A second tap runs nothing. A reply still queued is left to arrive. A delivered one is sent again only while it is
 * the latest thing Neo said and its order's card would read the same; otherwise the order is shown as it is now.
 */
async function repeatLastChoiceReplies(
  db: AppDatabase,
  session: ChatSessionRecord,
  input: { provider: WhatsAppProvider; appUrl?: string; now: string; eventId: string },
): Promise<TapReply> {
  const metadata = readChatMetadata(session);
  const last = metadata.presentation?.lastChoiceTap;
  if (!last?.messageIds.length) return { supersedes: false };
  const replies: Awaited<ReturnType<typeof readSentReply>>[] = [];
  for (const messageId of last.messageIds) replies.push(await readSentReply(db, messageId));
  if (replies.some((reply) => reply.pending)) return { supersedes: false };

  const current = await isLatestReply(db, session.id, last.messageIds.at(-1))
    && (!last.orderId || (await orderCardDigest(db, last.orderId)) === last.orderCard)
    && replies.every((reply) => reply.content);
  if (!current) {
    return last.orderId
      ? sendFreshOrderCard(db, session, { ...input, orderId: last.orderId, tap: last, prefix: "You already tapped that, so here is the order as it is now." })
      : sendOutOfDateReply(db, session, input.provider, STALE_CHOICE_REPLY, input.now);
  }
  let outboundMessage: MessageEventRecord | undefined;
  const messageIds: string[] = [];
  for (const reply of replies) {
    outboundMessage = await insertOutboundWhatsAppMessage(db, session, input.provider, reply.content!, input.now);
    messageIds.push(outboundMessage.id);
  }
  await db.execute("UPDATE chat_sessions SET metadata_json = $1 WHERE id = $2", [
    JSON.stringify({ ...metadata, presentation: { ...metadata.presentation, lastChoiceTap: { ...last, messageIds } } }),
    session.id,
  ]);
  return { outboundMessage, supersedes: true };
}

/** A later tap on a confirmed publication card. A first reply still queued is left to arrive; otherwise the product is shown as it is now. */
async function sendPublishedProductReply(db: AppDatabase, session: ChatSessionRecord, provider: WhatsAppProvider, now: string, stale: boolean): Promise<TapReply> {
  // A newer turn may still be waiting to show its draft. Advancing the event would drop that reply.
  if (session.latestProcessedEventId && await db.queryOne(
    `SELECT 1 FROM message_events m
     JOIN outbox_commands c ON m.provider_message_id = 'outbox:' || c.id
     WHERE m.chat_session_id = $1 AND m.direction = 'outbound'
       AND c.status IN ('pending', 'processing', 'retry')
       AND c.canonical_payload_json::jsonb->>'sourceEventId' = $2 LIMIT 1`,
    [session.id, session.latestProcessedEventId],
  )) return { supersedes: false };

  if (stale) return sendOutOfDateReply(db, session, provider, STALE_CHOICE_REPLY, now);
  const last = readChatMetadata(session).presentation!.lastPublication!;
  for (const messageId of last.messageIds) if ((await readSentReply(db, messageId)).pending) return { supersedes: false };

  const merchant = session.userId ? await merchantForOwner(db, session.userId) : undefined;
  const product = await getProduct(db, last.productId);
  const store = await getStore(db, product.storeId);
  if (!merchant || store.merchantId !== merchant.id || product.status !== "published") return sendOutOfDateReply(db, session, provider, STALE_CHOICE_REPLY, now);
  const content = productPublishedMessage(product, await getProductVariant(db, last.variantId), merchant, store, "already");
  return { outboundMessage: await insertOutboundWhatsAppMessage(db, session, provider, content, now), supersedes: true };
}

/** The order as it stands now, with buttons that work again, sent in place of running an old tap. */
async function sendFreshOrderCard(
  db: AppDatabase,
  session: ChatSessionRecord,
  input: { provider: WhatsAppProvider; appUrl?: string; now: string; eventId: string; orderId: string; tap: { controlId: string; label: string }; prefix: string },
): Promise<TapReply> {
  const merchant = session.userId ? await merchantForOwner(db, session.userId) : undefined;
  const order = merchant ? (await ordersForMerchant(db, merchant.id)).find((item) => item.id === input.orderId) : undefined;
  if (!merchant || !order) return sendOutOfDateReply(db, session, input.provider, STALE_CHOICE_REPLY, input.now);

  const turn: TurnChoices = { sessionId: session.id, eventId: input.eventId, sends: 0, messageIds: [] };
  const outboundMessage = await choicesByTurn.run(turn, async () => insertOrderContextMessage(
    db, { session, provider: input.provider, appUrl: input.appUrl, now: input.now }, order,
    await sellerOrderDetailMessage(db, merchant, order, input.prefix),
  ));
  const stored = readChatMetadata(session);
  const metadata: ChatMetadata = { ...stored, sellerOrders: { step: "selected", selectedOrderId: order.id, selectedOrderNumber: order.orderNumber } };
  metadata.presentation = {
    ...stored.presentation,
    choiceOffer: turn.sent ? { ...turn.sent.offer, version: choiceSubjectVersion(metadata, turn.sent.offer) } : undefined,
    choiceMessageId: turn.sent?.messageId,
    choiceFromGreeting: undefined,
    heldChoiceOffer: undefined,
    // The same button again repeats this card rather than calling it out of date.
    lastChoiceTap: { controlId: input.tap.controlId, label: input.tap.label, stateVersion: session.stateVersion + 1, at: input.now, messageIds: turn.messageIds, orderId: order.id, orderCard: await orderCardDigest(db, order.id) },
  };
  const updated = await db.execute(
    `UPDATE chat_sessions SET role_context = 'seller', current_intent = 'seller_orders', state = 'seller_orders_selected',
       metadata_json = $1, last_message_at = $2, state_version = state_version + 1 WHERE id = $3 AND state_version = $4`,
    [JSON.stringify(metadata), input.now, session.id, session.stateVersion],
  );
  if (Number(updated.changes) !== 1) throw new Error("Conversation state conflict; retry this inbox event.");
  return { outboundMessage, supersedes: true };
}

/** True when nothing was sent after this message. Messages of one turn share a timestamp. */
async function isLatestReply(db: AppDatabase, chatSessionId: string, messageId: string | undefined): Promise<boolean> {
  if (!messageId) return false;
  const row = await db.queryOne<{ id: string }>(
    `SELECT shown.id FROM message_events shown
     WHERE shown.id = $1 AND shown.chat_session_id = $2 AND NOT EXISTS (
       SELECT 1 FROM message_events later
       WHERE later.chat_session_id = $2 AND later.direction = 'outbound' AND later.created_at > shown.created_at
     )`,
    [messageId, chatSessionId],
  );
  return Boolean(row);
}

type CommerceCategoryBrowseResolution =
  | { kind: "matched"; reply: string }
  | { kind: "stale_tap" }
  | { kind: "none" };

/**
 * Resolves a reply against the stored category-browse offer. A matched choice is handed back as the value
 * the existing parser recognises (its `args.reply`). A tap on any other category list (retired, expired,
 * superseded or another participant's) is stale. Everything else is an ordinary message.
 */
async function resolveCommerceCategoryBrowseOffer(
  db: AppDatabase,
  session: ChatSessionRecord | undefined,
  event: WhatsAppInboundWebhookEvent,
  now: string,
): Promise<CommerceCategoryBrowseResolution> {
  // While support holds the conversation, the normal paused path handles the message.
  if (session && (session.automationStatus === "paused" || (await openSupportCaseForSession(db, session.id))?.automationScope === "conversation")) return { kind: "none" };
  const body = event.body?.trim() ?? "";
  const tappedId = event.messageType === "interactive" && offerIdFromControlId(body)?.startsWith(CATEGORY_BROWSE_OFFER_ID_PREFIX) ? body : undefined;
  const offer = session ? readChatMetadata(session).presentation?.categoryBrowseOffer : undefined;
  const resolution = session && offer && (event.messageType === "text" || event.messageType === "interactive")
    && await isCategoryBrowsePromptCurrent(db, session)
    ? resolveOfferReply(offer, tappedId ? { tappedId } : { text: body }, {
        participant: session.id,
        workspace: "neo",
        goal: CATEGORY_BROWSE_OFFER_PURPOSE,
        subjectVersion: CATEGORY_BROWSE_VERSION,
        currentOfferId: offer.offerId,
        now,
      })
    : undefined;

  if (resolution?.status === "resolved") {
    const reply = resolution.choice.action.args.reply;
    return { kind: "matched", reply: typeof reply === "string" ? reply : resolution.choice.label };
  }
  return tappedId ? { kind: "stale_tap" } : { kind: "none" };
}

function hasUnfinishedDraft(metadata: ChatMetadata): boolean {
  return [metadata.sellerRegistration, metadata.productCreation, metadata.sellerOrders, metadata.sellerCustomers]
    .some((draft) => draft && draft.step !== "completed")
    || Boolean(metadata.buyerReturn && metadata.buyerReturn.step !== "submitted");
}

/**
 * True while the category list is still the question being asked: nothing is waiting on the buyer and no
 * newer message (payment notice, notification, late-event notice) has been sent to the conversation.
 */
async function isCategoryBrowsePromptCurrent(db: AppDatabase, session: ChatSessionRecord): Promise<boolean> {
  const metadata = readChatMetadata(session);
  if (session.state !== "buyer_discovery_search" || !isIdleForBuyerBrowse(session.state, metadata) || hasUnfinishedDraft(metadata)) return false;
  const latest = await db.queryOne<{ id: string }>(
    "SELECT id FROM message_events WHERE chat_session_id = $1 AND direction = 'outbound' ORDER BY created_at DESC, id DESC LIMIT 1",
    [session.id],
  );
  return latest !== undefined && latest !== null && latest.id === metadata.presentation?.categoryBrowseMessageId;
}

/** Anything sent but a button tap ends an earlier photo, a caption on another photo or file included, unless it is a typed short request to shop for what the photo shows. */
const endsPhoto = (event: WhatsAppInboundWebhookEvent) => event.messageType !== "interactive" && !asksAboutPhoto(event);

/** Before the message is answered, with or without a turn, so no branch of it leaves the photo, or a button that reads it, usable. */
async function forgetPhoto(db: AppDatabase, session: ChatSessionRecord): Promise<ChatSessionRecord> {
  const { pendingItemPhoto, ...metadata } = readChatMetadata(session);
  if (!pendingItemPhoto) return session;
  await db.execute("UPDATE chat_sessions SET metadata_json = (metadata_json::jsonb - 'pendingItemPhoto')::text WHERE id = $1", [session.id]);
  return { ...session, metadata };
}

/** Records the inbound tap (for redelivery dedupe) and replies, leaving the conversation state untouched. */
async function answerTapWithoutTurn(
  db: AppDatabase,
  input: {
    event: WhatsAppInboundWebhookEvent;
    provider: WhatsAppProvider;
    now: string;
    routeConversationIdentity?: string;
    inboxEvent?: { id: string; occurredAt: string; providerSequence?: string; receiptOrder: number };
    /** The body was a button's own ID. Sent as text it is not something a person said, so it ends nothing. */
    controlId?: boolean;
    respond?: (transaction: AppDatabase, session: ChatSessionRecord) => Promise<TapReply>;
  },
): Promise<{ session: ChatSessionRecord; message: MessageEventRecord; duplicate: boolean; outboundMessage?: MessageEventRecord }> {
  const { event, provider, now } = input;
  return db.transaction(async (transaction) => {
    // Concurrent redeliveries of one tap queue here, so the later copies see the first one's record.
    await transaction.execute("SELECT pg_advisory_xact_lock(hashtext($1))", [`${provider.name}:${event.eventId}`]);
    const duplicate = await transaction.queryOne<WebhookEventRow>(
      "SELECT message_event_id FROM whatsapp_webhook_events WHERE provider = $1 AND provider_event_id = $2",
      [provider.name, event.eventId],
    );
    if (duplicate) {
      const message = await getMessageEvent(transaction, duplicate.message_event_id);
      return { session: await getChatSession(transaction, message.chatSessionId), message, duplicate: true };
    }
    const opened = await getOrCreateWhatsAppSession(transaction, event.fromPhoneNumber, now, input.routeConversationIdentity);
    const session = endsPhoto(event) && !input.controlId ? await forgetPhoto(transaction, opened) : opened;
    const messageId = createSortableId(new Date(now));
    await transaction.execute(
      `INSERT INTO message_events (
        id, chat_session_id, provider, direction, provider_message_id, message_type, body, raw_payload, created_at
      ) VALUES ($1, $2, $3, 'inbound', $4, $5, $6, $7, $8)`,
      [messageId, session.id, provider.name, required(event.providerMessageId, "Provider message id"), event.messageType, nullable(event.body), JSON.stringify(event.rawPayload), now],
    );
    await transaction.execute(
      `INSERT INTO whatsapp_webhook_events (id, message_event_id, provider, provider_event_id, payload_json, processed_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), messageId, provider.name, required(event.eventId, "Provider event id"), JSON.stringify(event.rawPayload), now],
    );
    const { outboundMessage, supersedes } = input.respond
      ? await input.respond(transaction, session)
      : await sendOutOfDateReply(transaction, session, provider, "That list is out of date, so I did not change anything. Type a product, or \"browse categories\" for a fresh list.", now);
    // Outbox delivery drops a reply whose source is not the session's latest processed event.
    if (input.inboxEvent && supersedes) {
      await transaction.execute(
        `UPDATE chat_sessions SET latest_processed_event_id = $1, latest_processed_occurred_at = $2,
           latest_processed_sequence = COALESCE($3, latest_processed_sequence), latest_processed_receipt_order = $4
         WHERE id = $5`,
        [input.inboxEvent.id, input.inboxEvent.occurredAt, input.inboxEvent.providerSequence ?? null, input.inboxEvent.receiptOrder, session.id],
      );
    }
    return { session, message: await getMessageEvent(transaction, messageId), duplicate: false, outboundMessage };
  });
}

function truncateRowTitle(value: string): string {
  const characters = Array.from(value);
  return characters.length > CATEGORY_ROW_TITLE_LIMIT ? `${characters.slice(0, CATEGORY_ROW_TITLE_LIMIT - 1).join("").trimEnd()}…` : value;
}

function buyerDiscoveryClarificationMessage(body: string, categories: CatalogueOverview | undefined): WhatsAppOutboundMessageContent {
  return categories ? categoryBrowseMessage(categories, body) : textInputPrompt(body);
}

async function sellerWorkspaceEntryMessage(
  db: AppDatabase,
  input: {
    user: UserRecord;
    merchant: MerchantRecord;
    store: StoreRecord;
    appUrl?: string;
    attentionEnabled: boolean;
    returning: boolean;
  },
): Promise<WhatsAppOutboundMessageContent> {
  const { merchant, store } = input;
  const [catalogue, payoutAccount, attention] = await Promise.all([
    catalogueSummaryForStore(db, store.id),
    activePayoutAccountForMerchant(db, merchant.id),
    input.attentionEnabled
      ? getSellerAttentionSummary(db, { merchantId: merchant.id, actorUserId: input.user.id, limit: 30 })
      : undefined,
  ]);
  const setupSteps = [
    merchant.verificationStatus === "verified",
    Boolean(merchant.whatsappNumber),
    Boolean(store.nameChangedAt),
    store.status === "active",
    Boolean(merchant.pickupAddressId),
    catalogue.publishedProducts > 0,
    Boolean(payoutAccount),
  ];
  const completed = setupSteps.filter(Boolean).length;
  const attentionCount = attention?.total ?? 0;
  const needsShopName = !store.nameChangedAt;
  const needsHandoff = !merchant.pickupAddressId;
  const needsProduct = catalogue.totalProducts === 0;
  const recommendation = attentionCount > 0
    ? "Open the highest-priority item first."
    : needsShopName
      ? "Choose your shop name. You can do this once."
    : needsHandoff
      ? "Add a private courier handoff point so buyers can get a delivery price. You do not need a public shop."
    : needsProduct
      ? "Add your first product."
      : !payoutAccount
        ? "Finish your protected payout setup."
        : merchant.verificationStatus !== "verified"
          ? "Complete secure identity verification before protected financial activity."
          : "Keep product stock current.";
  const body = input.returning
    ? [
        `Welcome back to ${store.name}. You have ${attentionCount} item${attentionCount === 1 ? "" : "s"} needing attention.`,
        `Setup progress: ${completed} of ${setupSteps.length} complete.`,
        `Recommendation: ${recommendation}`,
      ].join("\n")
    : [
        "Let’s set up your store. We’ll start with the basics.",
        `Store: ${store.name}. Setup progress: ${completed} of ${setupSteps.length} complete.`,
        needsShopName
          ? "Your seller workspace is ready. Next, choose your shop name. You can do this once."
          : needsHandoff
            ? "Next, add a private courier handoff point. It can be your home, workspace, warehouse, an agreed rider pickup point, or a drop-off point; buyers will not see it."
            : "Your seller workspace is ready. Next, add your first product.",
      ].join("\n");

  const next = attentionCount > 0
    ? { label: "View attention", id: "View attention", path: "/seller/attention" }
    : needsShopName
      ? { label: "Name shop", id: "Name shop", path: "/seller" }
    : needsHandoff
      ? { label: "Add handoff", id: "Add handoff", path: "/seller/handoff" }
    : needsProduct
      ? { label: "Add product", id: "Add product", path: "/seller/catalogue" }
      : completed < setupSteps.length
        ? { label: "Continue setup", id: "Verify shop", path: merchant.verificationStatus !== "verified" ? "/seller/payout-verification" : "/seller" }
        : { label: "Add product", id: "Add product", path: "/seller/catalogue" };
  return interactiveButtons(body, [{ id: next.id, title: next.label }]);
}

function productDraftConfirmationMessage(draft: CatalogueDraft, prefix?: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(`${prefix ? `${prefix}\n\n` : ""}This is what buyers will see. Check the price, stock, variants, and photos before publishing.\n\n${draft.title}\nPrice: ${formatSellerNaira(draft.price)}\nStock: ${draft.stock}\nPrimary photo: ${draft.imageUrl ? "Added" : "Not added"}`, [
    { id: "publish", title: "Publish" },
    { id: "edit details", title: "Edit details" },
    { id: "keep as draft", title: "Keep as draft" },
  ]);
}

function productPublicationConfirmationMessage(
  draft: ProductCreationMetadata & { title: string; price: number; stock: number; checkpointId: string },
  prefix?: string,
): WhatsAppOutboundMessageContent {
  const summary = `Publish ${draft.title} at ₦${(draft.price / 100).toLocaleString("en-NG")} with ${draft.stock} available?`;
  return interactiveButtons(`${prefix ? `${prefix}\n\n` : ""}${summary}`, [
    { id: productPublishConfirmationId(required(draft.publishConfirmationFor, "Product publication confirmation")), title: "Confirm publish" },
    { id: productPublishCancellationId(required(draft.publishConfirmationFor, "Product publication confirmation")), title: "Cancel" },
  ]);
}

function productPublishedMessage(product: ProductRecord, variant: ProductVariantRecord, merchant: MerchantRecord, store: StoreRecord, when: "now" | "already" = "now"): WhatsAppOutboundMessageContent {
  const published = `${product.title} is ${when} published. Price: ${formatSellerNaira(product.basePrice)}. Stock: ${variant.quantityAvailable}.`;

  if (merchant.verificationStatus === "verified") {
    return sellerActionMenuMessage(`${published}\n✓ ${store.name} is a verified shop, so buyers will see its badge.`);
  }

  if (merchant.verificationStatus === "pending") {
    return interactiveButtons(`${published}\nYour verification request is pending. The badge appears only after the checks pass.`, [
      { id: "Add product", title: "Add product" },
      { id: "View orders", title: "View orders" },
    ]);
  }

  return interactiveButtons(`${published}\nYour shop is live without a verification badge. Verification is optional.`, [
    { id: "Verify shop", title: "Verify shop" },
    { id: "Add product", title: "Add product" },
  ], "You can keep selling without a badge.");
}

function productCorrectionMessage(): WhatsAppOutboundMessageContent {
  return interactiveButtons("Send corrected product details in one message. Example: Ankara dress ₦25,000, 3 pieces. Your saved fields stay unchanged until the correction is valid.", [
    { id: "Review draft", title: "Review draft" },
    { id: "Add photo", title: "Add photo" },
    { id: "Save and exit", title: "Save and exit" },
  ]);
}

function selectionRetryMessage(): WhatsAppOutboundMessageContent {
  return interactiveButtons("Please choose one of the listed options, or send another search.", [
    { id: "1", title: "Option 1" },
    { id: "2", title: "Option 2" },
    { id: "3", title: "Option 3" },
  ]);
}

function selectionRequiredBody(nativeCatalogue: boolean): string {
  return nativeCatalogue
    ? "Please open View items and select the exact product you mean. To order, add it to your cart and send the cart here."
    : "Please choose one of the listed options, or send another search.";
}

function selectionRequiredMessage(nativeCatalogue: boolean, body = selectionRequiredBody(nativeCatalogue), availableSelectionCount = 3): WhatsAppOutboundMessageContent {
  return nativeCatalogue
    ? textInputPrompt(body)
    : availableSelectionCount > 0
      ? interactiveButtons(body, Array.from({ length: Math.min(3, availableSelectionCount) }, (_, index) => ({ id: String(index + 1), title: `Option ${index + 1}` })))
      : textInputPrompt(body);
}

function groundedSelectionRecoveryMessage(
  response: GroundedBuyerDiscoveryResponse,
  availableSelectionCount: number,
): WhatsAppOutboundMessageContent {
  if (response.surface !== "option_list" || availableSelectionCount < 1) return textInputPrompt(response.body);
  return interactiveButtons(
    response.body,
    Array.from({ length: Math.min(3, availableSelectionCount) }, (_, index) => ({
      id: String(index + 1),
      title: `Option ${index + 1}`,
    })),
  );
}

function buyerRecommendationsMessage(recommendations: BuyerRecommendation[], query: string, deliveryQuoteBlocked = false, dialoguePolicyNotice?: string): WhatsAppOutboundMessageContent {
  const deliveryBoundary = deliveryQuoteBlocked ? " I need the exact delivery address before a courier can confirm the fee or arrival time." : "";
  return buyerRecommendationListMessage(
    withDialoguePolicyNotice(dialoguePolicyNotice, `You’re looking for ${shortText(query, 80)}. Here are the best current matches.${deliveryBoundary} Open View options to choose a current match.`),
    recommendations,
  );
}

function buyerRecommendationListMessage(body: string, recommendations: BuyerRecommendation[]): WhatsAppOutboundMessageContent {
  return interactiveList(body, "View options", [
    {
      title: "Top picks",
      rows: recommendations.slice(0, 5).map((recommendation, index) => ({
        id: String(index + 1),
        title: shortText(`${index + 1}. ${recommendation.title}`, 24),
        description: shortText(recommendationListSummary(recommendation), 72),
      })),
    },
  ]);
}

function externalSupplyResultsBody(query: string, recommendations: ExternalBuyerRecommendation[]): string {
  const providers = [...new Set(recommendations.map((recommendation) => recommendation.providerLabel))].join(" and ");
  return `I couldn't find a current Neo seller option for ${shortText(query, 80)}. I found ${recommendations.length} currently listed option${recommendations.length === 1 ? "" : "s"} from ${providers}. Choose one to continue on the provider's checkout.`;
}

function supplyComparisonBody(query: string, nativeRecommendations: BuyerRecommendation[], externalRecommendations: ExternalBuyerRecommendation[]): string {
  const providers = [...new Set(externalRecommendations.map((recommendation) => recommendation.providerLabel))].join(" and ");
  return `I found ${nativeRecommendations.length} Neo seller option${nativeRecommendations.length === 1 ? "" : "s"} and ${externalRecommendations.length} currently listed option${externalRecommendations.length === 1 ? "" : "s"} from ${providers} for ${shortText(query, 80)}. Neo checkout applies only to Neo seller options; external options continue on the provider.`;
}

function supplyComparisonMessage(
  body: string,
  nativeRecommendations: BuyerRecommendation[],
  externalRecommendations: ExternalBuyerRecommendation[],
): WhatsAppOutboundMessageContent {
  return interactiveList(body, "Compare options", [
    {
      title: "Neo sellers",
      rows: nativeRecommendations.slice(0, 3).map((recommendation, index) => ({
        id: String(index + 1),
        title: shortText(`${index + 1}. ${recommendation.title}`, 24),
        description: shortText(`${formatNaira(recommendation.price)} · Neo checkout`, 72),
      })),
    },
    {
      title: "External checkout",
      rows: externalRecommendations.slice(0, 3).map((recommendation, index) => ({
        id: String(nativeRecommendations.length + index + 1),
        title: shortText(`${nativeRecommendations.length + index + 1}. ${recommendation.title}`, 24),
        description: shortText(externalRecommendationSummary(recommendation), 72),
      })),
    },
  ]);
}

function externalSupplyRecommendationsMessage(body: string, recommendations: ExternalBuyerRecommendation[]): WhatsAppOutboundMessageContent {
  return interactiveList(body, "View options", [{
    title: "External options",
    rows: recommendations.map((recommendation, index) => ({
      id: String(index + 1),
      title: shortText(`${index + 1}. ${recommendation.title}`, 24),
      description: shortText(externalRecommendationSummary(recommendation), 72),
    })),
  }]);
}

function externalRecommendationSummary(recommendation: ExternalBuyerRecommendation): string {
  const delivery = recommendation.deliveryDays
    ? `${recommendation.deliveryDays.minimum}–${recommendation.deliveryDays.maximum} days`
    : "Delivery estimate unavailable";
  return [formatNaira(recommendation.price), recommendation.providerLabel, delivery, "Currently listed"].join(" · ");
}

function externalCheckoutBody(recommendation: ExternalBuyerRecommendation): string {
  return [
    `You selected ${recommendation.title}, currently listed at ${formatNaira(recommendation.price)} on ${recommendation.providerLabel}.`,
    "You’ll complete checkout with the provider. Neo has not created an order, taken payment, or confirmed availability.",
  ].join("\n");
}

function externalCheckoutMessage(body: string, providerLabel: string, url: string): WhatsAppOutboundMessageContent {
  return {
    messageType: "interactive",
    body,
    interactive: {
      type: "cta_url",
      body,
      buttonText: `Continue on ${shortText(providerLabel, 16)}`,
      url,
    },
  };
}

function mixedCartRecoveryGroups(items: Array<{ quantity: number; selected: BuyerRecommendation }>): NonNullable<BuyerDiscoveryMetadata["mixedCartRecovery"]> {
  const groups = new Map<string, { storeId: string; merchantId: string; items: Array<{ variantId: string; quantity: number }> }>();
  for (const item of items) {
    const current = groups.get(item.selected.storeId) ?? { storeId: item.selected.storeId, merchantId: item.selected.merchantId, items: [] };
    current.items.push({ variantId: item.selected.variantId, quantity: item.quantity });
    groups.set(item.selected.storeId, current);
  }
  return { groups: [...groups.values()] };
}

function sellerFirstCartRecoveryMessage(items: Array<{ quantity: number; selected: BuyerRecommendation }>): WhatsAppOutboundMessageContent {
  const groups = mixedCartRecoveryGroups(items).groups;
  return interactiveList("Choose one shop to continue. Neo will create nothing until you choose.", "Choose shop", [{
    title: "Selected shops",
    rows: groups.slice(0, 10).map((group) => {
      const selected = items.filter((item) => item.selected.storeId === group.storeId);
      const units = selected.reduce((total, item) => total + item.quantity, 0);
      const total = selected.reduce((sum, item) => sum + item.selected.price * item.quantity, 0);
      return {
        id: `continue_shop:${group.storeId}`,
        title: shortText(`Continue with ${selected[0]!.selected.storeName}`, 24),
        description: shortText(`${units} ${units === 1 ? "item" : "items"} · ${formatNaira(total)}`, 72),
      };
    }),
  }]);
}

async function sendBuyerRecommendationMessages(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    user: UserRecord;
    provider: WhatsAppProvider;
    appUrl?: string;
    metaCatalogId?: string;
    buyerCheckoutFlowId?: string;
    buyerCheckoutFlowEnabled?: boolean;
    flowTokenSecret?: string;
    commerceState: CommerceSessionState;
    now: string;
  },
  recommendations: BuyerRecommendation[],
  deliveryQuoteBlocked = false,
  dialoguePolicyNotice?: string,
): Promise<MessageEventRecord> {
  const visibleRecommendations = recommendations.slice(0, 5);

  if (input.metaCatalogId) {
    const mappings = await syncedMetaCatalogItems(db, visibleRecommendations.map((recommendation) => recommendation.variantId), input.metaCatalogId);
    if (mappings.length === visibleRecommendations.length) {
      const deliveryBoundary = deliveryQuoteBlocked ? " I need the exact delivery address before a courier can confirm the fee or arrival time." : "";
      const query = input.commerceState.buyer.productQuery ?? "these products";
      const body = withDialoguePolicyNotice(dialoguePolicyNotice, `You’re looking for ${shortText(query, 80)}. Here are the best current matches.${deliveryBoundary} Open View items to choose a current match.`);
      return insertOutboundWhatsAppMessage(db, input.session, input.provider, {
        messageType: "interactive",
        body,
        interactive: {
          type: "product_list",
          headerText: `${neoBrand("neo").name} top picks`,
          body,
          footerText: "Verified shops show a badge beside their name.",
          catalogId: input.metaCatalogId,
          sections: [{ title: "In-stock options", productRetailerIds: mappings.map((mapping) => mapping.productRetailerId) }],
        },
      }, input.now);
    }
  }

  return insertOutboundWhatsAppMessage(
    db,
    input.session,
    input.provider,
    buyerRecommendationsMessage(visibleRecommendations, input.commerceState.buyer.productQuery ?? "these products", deliveryQuoteBlocked, dialoguePolicyNotice),
    input.now,
  );
}

async function sendGroundedBuyerRecommendationMessages(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    user: UserRecord;
    provider: WhatsAppProvider;
    appUrl?: string;
    metaCatalogId?: string;
    buyerCheckoutFlowId?: string;
    buyerCheckoutFlowEnabled?: boolean;
    flowTokenSecret?: string;
    commerceState: CommerceSessionState;
    now: string;
  },
  recommendations: BuyerRecommendation[],
  response: GroundedBuyerDiscoveryResponse,
  nativeProductRetailerIds?: string[],
): Promise<MessageEventRecord> {
  const visibleRecommendations = recommendations.slice(0, 5);
  if (response.surface === "product_list" && input.metaCatalogId && (nativeProductRetailerIds?.length ?? 0) >= visibleRecommendations.length) {
    return insertOutboundWhatsAppMessage(db, input.session, input.provider, {
      messageType: "interactive",
      body: response.body,
      interactive: {
        type: "product_list",
        headerText: `${neoBrand("neo").name} top picks`,
        body: response.body,
        footerText: "Verified shops show a badge beside their name.",
        catalogId: input.metaCatalogId,
        sections: [{ title: "In-stock options", productRetailerIds: nativeProductRetailerIds?.slice(0, 5) ?? [] }],
      },
    }, input.now);
  }
  return insertOutboundWhatsAppMessage(db, input.session, input.provider, interactiveList(response.body, "View options", [
    {
      title: "Top picks",
      rows: visibleRecommendations.map((recommendation, index) => ({
        id: String(index + 1),
        title: shortText(`${index + 1}. ${recommendation.title}`, 24),
        description: shortText(recommendationListSummary(recommendation), 72),
      })),
    },
  ]), input.now);
}

async function sendBuyerCheckoutFlowLaunch(
  db: AppDatabase,
  input: {
    session: ChatSessionRecord;
    user: UserRecord;
    provider: WhatsAppProvider;
    buyerCheckoutFlowId?: string;
    buyerCheckoutFlowEnabled?: boolean;
    flowTokenSecret?: string;
    commerceState: CommerceSessionState;
    now: string;
  },
  query: string,
  recommendations: BuyerRecommendation[],
  options: {
    body?: string;
    buttonText?: string;
    recoveryItems?: Array<{ productVariantId: string; quantity: number }>;
    checkoutItems?: Array<{ productVariantId: string; quantity: number }>;
    checkoutDraftActionId?: string;
    failureFallback?: WhatsAppOutboundMessageContent;
  } = {},
): Promise<MessageEventRecord | undefined> {
  if (!input.buyerCheckoutFlowEnabled || !input.buyerCheckoutFlowId || !input.flowTokenSecret || recommendations.length === 0) return undefined;
  const flowQuery = input.commerceState.buyer.productQuery?.trim() || query || "Selected products";
  const launch = await createBuyerCheckoutFlowSession(db, {
    actorUserId: input.user.id,
    chatSessionId: input.session.id,
    query: flowQuery,
    tokenSecret: input.flowTokenSecret,
    initialFilters: buyerCheckoutFiltersFromConversation(input.commerceState),
    ...(options.recoveryItems?.length ? { recoveryItems: options.recoveryItems } : {}),
    ...(options.checkoutItems?.length ? { checkoutItems: options.checkoutItems } : {}),
    ...(options.checkoutDraftActionId ? { checkoutDraftActionId: options.checkoutDraftActionId } : {}),
    now: input.now,
  });
  const message = options.body ?? `I found ${launch.matchCount} in-stock ${launch.matchCount === 1 ? "match" : "matches"} for “${query}” from ${launch.sellerCount} Neo ${launch.sellerCount === 1 ? "seller" : "sellers"}.`;
  const flowMessage = whatsappDataExchangeFlowMessage(
    message,
    options.buttonText ?? "View options",
    input.buyerCheckoutFlowId,
    launch.flowToken,
    launch.startScreen,
    "One checkout can contain products from one shop only.",
  );
  if (typeof flowMessage === "string") throw new Error("Buyer checkout Flow launch must be a structured WhatsApp message.");
  const fallback = options.failureFallback;
  return await insertOutboundWhatsAppMessage(db, input.session, input.provider, {
    ...flowMessage,
    ...(fallback ? { deliveryFailureFallback: typeof fallback === "string" ? { messageType: "text", body: fallback } : fallback } : {}),
  }, input.now);
}

function buyerCheckoutFiltersFromConversation(state: CommerceSessionState): Partial<BuyerCheckoutDiscoveryFilters> {
  return {
    ...(state.buyer.minimumPriceNaira === undefined ? {} : { minimumPriceNaira: state.buyer.minimumPriceNaira }),
    ...(state.buyer.maximumPriceNaira === undefined ? {} : { maximumPriceNaira: state.buyer.maximumPriceNaira }),
    ...(state.buyer.colour?.trim() ? { color: state.buyer.colour.trim() } : {}),
    ...(state.buyer.size?.trim() ? { size: state.buyer.size.trim() } : {}),
    ...(state.buyer.location?.trim() ? { location: state.buyer.location.trim() } : {}),
  };
}

function withDialoguePolicyNotice(notice: string | undefined, body: string): string {
  return notice ? `${notice} ${body}` : body;
}

async function sendSelectedProductContextMessage(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; appUrl?: string; now: string },
  selected: BuyerRecommendation,
  body = selectedProductContextBody(selected),
): Promise<MessageEventRecord> {
  const mediaUrl = publicMediaUrl(selected.imageUrl, input.appUrl);
  return insertOutboundWhatsAppMessage(
    db,
    input.session,
    input.provider,
    mediaUrl ? { messageType: "image", mediaUrl, body: shortText(body, 1_024) } : textInputPrompt(body),
    input.now,
  );
}

function selectedProductContextBody(selected: BuyerRecommendation): string {
  return [
    `You selected ${selected.title}. Open its product card, choose an available option and quantity, add it to your cart, then send the cart here. Neo will collect delivery details after the cart arrives.`,
    selected.whySuggested ? `Why this was suggested: ${selected.whySuggested}` : undefined,
  ].filter(Boolean).join("\n");
}

function selectedProductCheckoutBody(selected: BuyerRecommendation): string {
  return [
    `You selected ${selected.title} at ${formatNaira(selected.price)} each. Choose the quantity and add the delivery address before Neo creates the order or asks for payment.`,
    selected.whySuggested ? `Why this was suggested: ${selected.whySuggested}` : undefined,
  ].filter(Boolean).join("\n");
}

function buyerCheckoutRetryMessage(selected: BuyerRecommendation): WhatsAppOutboundMessageContent {
  return interactiveButtons(
    `WhatsApp checkout is temporarily unavailable, but ${selected.title} is still selected. Retry here; Neo will not send you to the seller or create an order before your final confirmation.`,
    [
      { id: "Retry checkout", title: "Retry checkout" },
      { id: "Browse categories", title: "Browse categories" },
    ],
  );
}

async function sendSelectedProductImage(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; appUrl?: string; now: string },
  selected: BuyerRecommendation | undefined,
  orderNumber?: string,
  composedBody?: string,
  availableSelectionCount = 0,
): Promise<MessageEventRecord> {
  if (!selected) {
    return insertOutboundWhatsAppMessage(db, input.session, input.provider, selectionRequiredMessage(false, composedBody, availableSelectionCount), input.now);
  }

  const mediaUrl = publicMediaUrl(selected.imageUrl, input.appUrl);
  const label = orderNumber ? `${selected.title} from order ${orderNumber}.` : `${selected.title}.`;
  const content = mediaUrl
    ? { messageType: "image" as const, mediaUrl, body: shortText(composedBody ?? label, 1_024) }
    : textInputPrompt(composedBody ?? `I don't have a product photo for ${selected.title} yet.`);
  return insertOutboundWhatsAppMessage(db, input.session, input.provider, content, input.now);
}

function publicMediaUrl(mediaUrl: string | undefined, appUrl: string | undefined): string | undefined {
  const value = optional(mediaUrl);
  if (!value) return undefined;
  if (/^https:\/\//i.test(value)) return value;
  const base = optional(appUrl);
  return base ? new URL(value, base).toString() : undefined;
}

async function sellerOrderListMessage(db: AppDatabase, orders: OrderRecord[]): Promise<WhatsAppOutboundMessageContent> {
  return interactiveList("These paid orders need your action. Choose one to continue.", "Choose order", [
    {
      title: "Needs action",
      rows: await Promise.all(orders.map(async (order, index) => {
        const action = nextSellerOrderAction(order, await latestPendingShipmentQuote(db, order.id));

        return {
          id: String(index + 1),
          title: shortText(`${index + 1}. ${sellerOrderName(order)}`, 24),
          description: shortText(`${action?.label ?? statusLabel(order.status)} · ${formatNaira(order.total)}`, 72),
        };
      })),
    },
  ]);
}

function sellerOrderFactListMessage(fact: SellerOrderListToolFact, body: string): WhatsAppOutboundMessageContent {
  return interactiveList(body, "Choose order", [
    {
      title: "Needs action",
      rows: fact.orders.map((order, index) => ({
        id: String(index + 1),
        title: shortText(`${index + 1}. ${order.itemTitle}`, 24),
        description: shortText(`${order.nextActionLabel ?? statusLabel(order.orderStatus)} · ${formatNaira(order.total)}`, 72),
      })),
    },
  ]);
}

function sellerOrderFactDetailBody(fact: SellerOrderDetailToolFact, prefix?: string): string {
  return [
    prefix,
    fact.nextAction === "confirm_stock" ? `Review ${fact.itemTitle} before accepting it.` : undefined,
    `${fact.itemTitle} · ${formatNaira(fact.total)}.`,
    `Buyer: ${fact.buyerPhoneNumber}. Status: ${statusLabel(fact.orderStatus)}.`,
    `Payment: ${fact.paymentStatus ? titleCase(fact.paymentStatus) : "No payment yet"}. Shipment: ${fact.shipmentTrackingNumber ?? (fact.shipmentStatus ? titleCase(fact.shipmentStatus) : "Not requested")}.`,
    fact.deliveryQuote ? `Delivery quote: ${formatNaira(fact.deliveryQuote.fee)} · ${fact.deliveryQuote.promisedDeliveryWindow}.` : undefined,
    fact.orderStatus === "in_transit" ? `${fact.itemTitle} is on the way.` : undefined,
    fact.orderStatus === "preparing" ? `${fact.itemTitle} is being prepared. Mark it ready only when it is packed.` : undefined,
    fact.nextActionLabel ? `Next action: ${fact.nextActionLabel}.` : "No seller action is available for this order right now.",
  ].filter(Boolean).join("\n");
}

function sellerOrderFactDetailMessage(fact: SellerOrderDetailToolFact, body = sellerOrderFactDetailBody(fact)): WhatsAppOutboundMessageContent {
  if (!fact.nextAction || !fact.nextActionLabel) return sellerActionMenuMessage(body);
  return interactiveButtons(body, [
    { id: fact.nextAction === "confirm_stock" ? "accept_order" : fact.nextAction, title: fact.nextActionLabel },
    { id: "Other orders", title: "Other orders" },
  ]);
}

function sellerCustomerListMessage(customers: SellerCustomerRecord[]): WhatsAppOutboundMessageContent {
  return interactiveList("Choose a customer to view their purchase history and available follow-up actions.", "Choose customer", [
    {
      title: "Customers",
      rows: customers.map((customer, index) => ({
        id: String(index + 1),
        title: shortText(`${index + 1}. ${customer.buyer.name ?? customer.buyer.phoneNumber}`, 24),
        description: shortText(`${sellerCustomerSegmentSummary(customer)} · ${customer.totalOrders} orders · ${formatNaira(customer.totalSpent)}`, 72),
      })),
    },
  ]);
}

function sellerCustomerFactListMessage(fact: SellerCustomerListToolFact, body: string): WhatsAppOutboundMessageContent {
  return interactiveList(body, "Choose customer", [{ title: "Customers", rows: fact.customers.map((customer, index) => ({
    id: String(index + 1),
    title: shortText(`${index + 1}. ${customer.displayName}`, 24),
    description: shortText(`${customer.segments.length ? customer.segments.map(titleCase).join(", ") : "Recent"} · ${customer.totalOrders} orders · ${formatNaira(customer.totalSpent)}`, 72),
  })) }]);
}

function sellerCustomerFactDetailBody(fact: SellerCustomerDetailToolFact, prefix?: string): string {
  return [
    prefix,
    `${fact.displayName}: ${fact.totalOrders} ${fact.totalOrders === 1 ? "order" : "orders"} · ${formatNaira(fact.totalSpent)}.`,
    `Buyer: ${fact.buyerPhoneNumber}. Segments: ${fact.segments.length ? fact.segments.map(titleCase).join(", ") : "Recent"}. Unpaid: ${fact.unpaidOrders}.`,
    fact.latestOrder ? `Latest order: ${fact.latestOrder.orderNumber} · ${titleCase(fact.latestOrder.orderStatus)}.` : undefined,
    "This read did not create a buyer chat session or send a follow-up message.",
  ].filter(Boolean).join("\n");
}

function sellerCustomerFactDetailMessage(fact: SellerCustomerDetailToolFact, body: string): WhatsAppOutboundMessageContent {
  const buttons = [
    ...(fact.unpaidOrders > 0 ? [{ id: "payment_reminder", title: "Payment nudge" }] : []),
    { id: "thank_you", title: "Thank-you note" },
    { id: "fresh_stock", title: "Fresh stock" },
    ...(fact.unpaidOrders > 0 ? [] : [{ id: "list", title: "Other customers" }]),
  ].slice(0, 3);
  return interactiveButtons(body, buttons);
}

function orderTrackingBody(fact: OrderStatusToolFact): string {
  const milestones = fact.trackingEvents.slice(-3).reverse().map((event) => {
    const occurredAt = new Date(event.occurredAt);
    const when = Number.isNaN(occurredAt.valueOf())
      ? ""
      : occurredAt.toLocaleString("en-NG", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: "Africa/Lagos" });
    return `• ${shortText(event.description || statusLabel(event.status), 100)}${event.location ? ` · ${shortText(event.location, 40)}` : ""}${when ? ` · ${when}` : ""}`;
  });
  return [
    `${fact.itemTitle} · ${fact.orderNumber}`,
    `Order: ${statusLabel(fact.orderStatus)}. Payment: ${statusLabel(fact.paymentStatus ?? "not_started")}.`,
    fact.shipmentStatus ? `Delivery: ${statusLabel(fact.shipmentStatus)}${fact.shipmentTrackingNumber ? ` · ${fact.shipmentTrackingNumber}` : ""}.` : "Delivery: not booked yet.",
    milestones.length ? "Recent delivery updates:" : undefined,
    ...milestones,
  ].filter(Boolean).join("\n");
}

function orderTrackingMessage(fact: OrderStatusToolFact, composedBody = orderTrackingBody(fact)): WhatsAppOutboundMessageContent {
  const returnAvailable = fact.orderStatus === "paid" || fact.orderStatus === "delivered";
  return interactiveButtons(composedBody, [
    { id: `Track order ${fact.orderNumber}`, title: "Refresh status" },
    ...(returnAvailable ? [{ id: "Return help", title: "Return help" }] : []),
    { id: "Get help", title: "Get help" },
  ].slice(0, 3));
}

function sellerAttentionMessage(fact: ConversationReadPlanResult["sellerAttentionContext"]): WhatsAppOutboundMessageContent {
  if (!fact) return textInputPrompt("I could not load a verified seller attention summary. Re-open your seller workspace and try again.");
  if (!fact.items.length) return interactiveButtons("Your attention list is clear. This read made no order, payment, stock, delivery, refund, or messaging changes.", [
    { id: "View orders", title: "View orders" },
    { id: "View catalogue", title: "View catalogue" },
  ]);
  return interactiveList(
    `${fact.total} current item${fact.total === 1 ? "" : "s"} ${fact.total === 1 ? "needs" : "need"} attention, ordered by urgency. Opening one only navigates to its existing workflow; it does not perform the action.`,
    "View attention",
    [{
      title: "Attention",
      rows: fact.items.slice(0, 10).map((item) => ({
        id: item.href,
        title: shortText(`P${item.priority} · ${item.title}`, 24),
        description: shortText(item.description, 72),
      })),
    }],
  );
}

function buyerPostPurchaseMessage(
  orders: BuyerOrderSummary[],
  selected: BuyerOrderSummary | undefined,
  operationRequested: boolean,
): WhatsAppOutboundMessageContent {
  if (!orders.length) return textInputPrompt("I could not find an order owned by this WhatsApp account. Check the number used for the purchase or send the order number.");
  if (!selected || operationRequested) {
    return interactiveList(
      selected
        ? `Choose what you need for ${selected.orderNumber}. Address and delivery-time requests pause for human review; Neo does not alter a live courier booking.`
        : "Choose one of your five most recent orders so Neo can bind the request to the correct purchase.",
      selected ? "Post-purchase help" : "Choose order",
      selected
        ? [{ title: selected.orderNumber, rows: [
            { id: "Track order", title: "Track order", description: statusLabel(selected.status) },
            { id: "Payment status", title: "Payment status", description: selected.paymentStatus ? statusLabel(selected.paymentStatus) : "No payment recorded" },
            { id: "Get help", title: "Get help", description: "Open human support" },
            { id: "Report delay", title: "Report delay", description: "Pause and record a delivery issue" },
            { id: "Return help", title: "Return or refund", description: "Continue through evidence and refund gates" },
            { id: "Change address", title: "Change address", description: "Request review; no courier mutation" },
            { id: "Reschedule delivery", title: "Reschedule", description: "Request review; no courier mutation" },
          ] }]
        : [{ title: "Recent orders", rows: orders.slice(0, 5).map((order) => ({
            id: `My order ${order.orderNumber}`,
            title: shortText(order.itemTitles[0] ?? order.orderNumber, 24),
            description: shortText(`${order.itemTitles.length > 1 ? `+${order.itemTitles.length - 1} more · ` : ""}${statusLabel(order.status)} · ${order.orderNumber}`, 72),
          })) }],
    );
  }
  return buyerPostPurchaseMessage(orders, selected, true);
}

function buyerPurchaseHistoryMessage(orders: BuyerOrderSummary[], prefix = "Here are your purchases and their current status. Choose an item to see its order details."): WhatsAppOutboundMessageContent {
  if (!orders.length) return textInputPrompt("I couldn’t find any orders purchased with this WhatsApp number.");
  return interactiveList(prefix, "Choose purchase", [{
    title: "Your purchases",
    rows: orders.slice(0, 10).map((order) => ({
      id: `Track order ${order.orderNumber}`,
      title: shortText(order.itemTitles[0] ?? order.orderNumber, 24),
      description: shortText(`${order.itemTitles.length > 1 ? `+${order.itemTitles.length - 1} more · ` : ""}${statusLabel(order.status)} · ${order.orderNumber}`, 72),
    })),
  }]);
}

function buyerReturnIssueMenuMessage(orders: BuyerOrderSummary[], selected: BuyerOrderSummary | undefined): WhatsAppOutboundMessageContent {
  if (!orders.length) return textInputPrompt("I could not find an order owned by this WhatsApp account. Check the number used for the purchase or send the order number.");
  if (!selected) return buyerPostPurchaseMessage(orders, selected, false);
  const choices: Array<{ type: DisputeType; title: string; description: string }> = [
    { type: "wrong_item", title: "Wrong item", description: "The item differs from the order" },
    { type: "damaged", title: "Damaged item", description: "The item arrived damaged" },
    { type: "missing_item", title: "Missing item", description: "Part of the order is missing" },
    { type: "not_delivered", title: "Not delivered", description: "The order did not arrive" },
    { type: "late_delivery", title: "Late delivery", description: "The delivery arrived late" },
    { type: "fake_product", title: "Product authenticity", description: "The product may not be genuine" },
    { type: "other", title: "Something else", description: "Describe another order issue" },
  ];
  return interactiveList(
    `What went wrong with ${selected.itemTitles[0] ?? `order ${selected.orderNumber}`}? Choose one issue. You’ll describe it and send one private photo or document here in WhatsApp.`,
    "Choose issue",
    [{ title: "Order issue", rows: choices.map((choice) => ({ id: `Return issue: ${choice.type}`, title: choice.title, description: choice.description })) }],
  );
}

function buyerReturnClaimPromptMessage(order: BuyerOrderSummary, issue: DisputeType): WhatsAppOutboundMessageContent {
  return interactiveButtons(
    `Tell me briefly what happened with ${order.itemTitles[0] ?? order.orderNumber}. Issue: ${statusLabel(issue)}. Next I’ll ask for one private photo or document.`,
    [{ id: "Cancel return", title: "Cancel return" }],
  );
}

function buyerReturnClaimPromptMessageFromMetadata(intake: BuyerReturnMetadata): WhatsAppOutboundMessageContent {
  return interactiveButtons(
    `Describe what happened with order ${intake.orderNumber}. Issue: ${statusLabel(intake.type)}. Send the description as text before attaching evidence.`,
    [{ id: "Cancel return", title: "Cancel return" }],
  );
}

function buyerReturnEvidencePromptMessage(intake: BuyerReturnMetadata): WhatsAppOutboundMessageContent {
  return interactiveButtons(
    `Description saved for ${intake.orderNumber}. Attach one relevant photo or document now. Neo stores it privately for this case and will never echo the file into chat.`,
    [{ id: "Cancel return", title: "Cancel return" }],
  );
}

function buyerReturnCaseConfirmationMessage(intake: BuyerReturnMetadata): WhatsAppOutboundMessageContent {
  const reference = required(intake.returnCaseId, "Return case reference").slice(0, 8).toUpperCase();
  return interactiveButtons(
    `Return case ${reference} is open for ${intake.orderNumber}. Your evidence was received privately. Neo will send status updates here; the next operational update is a review checkpoint, not a promised resolution time.`,
    [
      { id: `Track order ${intake.orderNumber}`, title: "View order" },
      { id: "Get help", title: "Get help" },
    ],
  );
}

function reorderCandidateMessage(candidate: ReorderCandidate | undefined): WhatsAppOutboundMessageContent {
  if (!candidate || candidate.resolution === "none") return textInputPrompt("I could not find a provider-confirmed purchase that can be reordered from this WhatsApp account.");
  if (candidate.resolution === "ambiguous" || !candidate.order) {
    return interactiveList("Choose one of your five most recent owned orders. Neo will recheck every seller, product, variant, quantity, price, and stock fact before making a cart.", "Choose order", [{
      title: "Recent orders",
      rows: candidate.recentOrders.slice(0, 5).map((order) => ({
        id: `Reorder ${order.orderNumber}`,
        title: shortText(order.orderNumber, 24),
        description: shortText(`${order.itemTitles.join(", ")} · ${statusLabel(order.status)} · ${formatNaira(order.total)}`, 72),
      })),
    }]);
  }
  const blocked = candidate.items.filter((item) => item.blockers.length > 0);
  const changed = candidate.items.filter((item) => item.priceChanged && item.blockers.length === 0);
  const itemLines = candidate.items.map((item) => {
    const blocker = item.blockers.length ? ` unavailable (${item.blockers.map((value) => value.replaceAll("_", " ")).join(", ")})` : "";
    const price = item.priceChanged && item.currentUnitPrice !== undefined
      ? ` price changed from ${formatNaira(item.previousUnitPrice)} to ${formatNaira(item.currentUnitPrice)}`
      : "";
    return `• ${item.title} ×${item.quantity}:${blocker || price || " available at the previous price"}`;
  });
  const body = [
    `Review ${candidate.order.orderNumber} before Neo creates a cart:`,
    ...itemLines,
    "Nothing unavailable will be removed unless you explicitly choose a reduced cart. A created cart does not reserve stock, create an order, start payment, or reuse the old courier quote.",
  ].join("\n");
  const buttons = blocked.length && changed.length
    ? [{ id: "Use available at current price", title: "Available + prices" }]
    : blocked.length
      ? [{ id: "Reorder available items", title: "Available items" }]
      : [{ id: "Accept current prices", title: "Accept prices" }];
  return interactiveButtons(body, [...buttons, { id: "My orders", title: "My orders" }]);
}

function reorderCartCreatedMessage(candidate: ReorderCandidate, cart: CartRecord): WhatsAppOutboundMessageContent {
  return interactiveButtons(
    `I’ve created a new cart using today’s price and stock. It has ${cart.items.reduce((sum, item) => sum + item.quantity, 0)} item${cart.items.length === 1 ? "" : "s"} from ${candidate.order?.orderNumber}, totalling ${formatNaira(cart.subtotal)}. Stock is not reserved and no order or payment exists yet.`,
    [
      { id: "I sent the cart", title: "Review new cart" },
      { id: "Cancel this task", title: "Cancel" },
    ],
  );
}

async function sellerOrderDetailMessage(db: AppDatabase, merchant: MerchantRecord, order: OrderRecord, prefix?: string): Promise<WhatsAppOutboundMessageContent> {
  const buyer = await getUser(db, order.buyerId);
  const payment = await paymentForOrder(db, order.id);
  const shipment = await shipmentForOrder(db, order.id);
  const quote = await latestPendingShipmentQuote(db, order.id);
  const bookingState = quote ? await shipmentBookingStateForQuote(db, quote.id) : undefined;
  const action = nextSellerOrderAction(order, quote);
  const blockedDispatch = action?.intent === "request_dispatch" && !canRequestSellerDispatch(merchant, order);
  const orderName = sellerOrderName(order);
  const body = [
    prefix,
    action?.intent === "confirm_stock" ? `Review ${orderName} before accepting it.` : undefined,
    `${orderName} · ${formatNaira(order.total)}.`,
    `Buyer: ${buyer.phoneNumber}. Status: ${statusLabel(order.status)}.`,
    `Payment: ${payment ? titleCase(payment.status) : "No payment yet"}. Shipment: ${shipment ? shipment.trackingNumber : "Not requested"}.`,
    quote ? `Delivery quote: ${formatNaira(quote.fee)} · ${quote.promisedDeliveryWindow}.` : undefined,
    order.status === "in_transit" ? `${orderName} is on the way.` : undefined,
    bookingState && ["pending", "processing", "retry", "reconciling"].includes(bookingState.status) ? "We’re checking this delivery. Don’t book it again." : undefined,
    order.status === "preparing" ? `${orderName} is being prepared. Mark it ready only when it is packed.` : undefined,
    action && !blockedDispatch ? `Next action: ${action.label}.` : blockedDispatch ? sellerDispatchBlockedCopy(merchant, order) : sellerOrderNoActionCopy(order),
  ]
    .filter(Boolean)
    .join("\n");

  if (bookingState && ["pending", "processing", "retry", "reconciling"].includes(bookingState.status)) {
    return interactiveButtons(body, [
      { id: "View tracking", title: "View tracking" },
      { id: "Get help", title: "Get help" },
    ]);
  }

  if (!action || blockedDispatch) {
    return sellerActionMenuMessage(body);
  }

  return interactiveButtons(body, [
    { id: action.intent === "confirm_stock" ? "accept_order" : action.intent, title: action.label },
    { id: "Other orders", title: "Other orders" },
  ]);
}

async function sellerOrderAcceptanceConfirmationMessage(db: AppDatabase, merchant: MerchantRecord, order: OrderRecord, token: string, prefix?: string): Promise<WhatsAppOutboundMessageContent> {
  const pickup = merchant.pickupAddressId ? await addressForUser(db, merchant.pickupAddressId, merchant.ownerUserId) : undefined;
  if (!pickup) throw new Error("Add a private courier handoff point before accepting this order.");
  const body = [
    prefix,
    `Accept ${sellerOrderName(order)} and start preparing it?`,
    `Current courier handoff: ${pickup.line1}, ${pickup.city}, ${pickup.state}.`,
    "Confirm this point or update it before accepting. Buyers will not see it as a public shop address.",
  ].filter(Boolean).join("\n\n");
  return interactiveButtons(body, sellerOrderAcceptanceButtons(token));
}

async function sellerOrderDispatchConfirmationMessage(
  db: AppDatabase,
  order: OrderRecord,
  quote: ShipmentQuoteRecord,
  token: string,
  prefix?: string,
): Promise<WhatsAppOutboundMessageContent> {
  const addresses = await shipmentQuoteAddresses(db, quote);
  const body = [
    prefix,
    `Review the delivery details before dispatching ${sellerOrderName(order)}.`,
    `Courier quote: ${formatNaira(quote.fee)} · ${quote.promisedDeliveryWindow}.`,
    `Pickup: ${addresses.pickup.line1}, ${addresses.pickup.city}, ${addresses.pickup.state}.`,
    `Delivery: ${addresses.delivery.line1}, ${addresses.delivery.city}, ${addresses.delivery.state}.`,
    `Quote expires: ${formatPaymentExpiry(quote.expiresAt)}.`,
    "Nothing is handed to the courier until you confirm this exact current quote.",
  ].filter(Boolean).join("\n");
  return interactiveButtons(body, sellerOrderDispatchButtons(token));
}

function sellerCustomerDetailMessage(merchant: MerchantRecord, customer: SellerCustomerRecord, prefix?: string): WhatsAppOutboundMessageContent {
  const latestOrder = customer.orders[0];
  const body = [
    prefix,
    `${customer.buyer.name ?? customer.buyer.phoneNumber}: ${customer.totalOrders} ${customer.totalOrders === 1 ? "order" : "orders"} · ${formatNaira(customer.totalSpent)}.`,
    `Segments: ${sellerCustomerSegmentSummary(customer)}. Unpaid: ${customer.unpaidOrders}.`,
    latestOrder ? `Latest order: ${latestOrder.orderNumber} · ${titleCase(latestOrder.status)}.` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  const buttons = [
    ...(customer.unpaidOrders > 0 ? [{ id: "payment_reminder", title: "Payment nudge" }] : []),
    { id: "thank_you", title: "Thank-you note" },
    { id: "fresh_stock", title: "Fresh stock" },
    ...(customer.unpaidOrders > 0 ? [] : [{ id: "list", title: "Other customers" }]),
  ].slice(0, 3);

  return interactiveButtons(body, buttons, merchant.businessName);
}

function sellerFollowUpPreviewMessage(
  customer: SellerCustomerRecord,
  message: string,
  reason: string,
  token: string,
  prefix?: string,
): WhatsAppOutboundMessageContent {
  const recipient = customer.buyer.name
    ? `${customer.buyer.name} (${customer.buyer.phoneNumber})`
    : customer.buyer.phoneNumber;
  const body = [
    prefix,
    "Review the recipient and message before sending.",
    `Recipient: ${recipient}`,
    `Message: ${message}`,
    `Reason: ${reason}`,
  ].filter(Boolean).join("\n");
  return interactiveButtons(body, sellerFollowUpButtons(token));
}

function sellerCustomerSegmentSummary(customer: SellerCustomerRecord): string {
  return customer.segments.length ? customer.segments.map((segment) => titleCase(segment)).join(", ") : "Recent";
}

function sellerFollowUpTemplateLabel(template: SellerFollowUpTemplate): string {
  return {
    payment_reminder: "payment nudge",
    thank_you: "thank-you note",
    fresh_stock: "fresh stock note",
  }[template];
}

async function sellerOrderActionBody(db: AppDatabase, order: OrderRecord, action: SellerOrderActionIntent, fact: SellerOrderFulfilmentActionFact): Promise<string> {
  const shipment = await shipmentForOrder(db, order.id);
  const orderName = sellerOrderName(order);

  if (action === "confirm_stock") {
    return `${orderName} is accepted. Mark it preparing when work begins.`;
  }

  if (action === "confirm_dispatch" && fact.providerOutcome === "queued") {
    return `Dispatch booking for ${orderName} is queued. Courier confirmation and tracking are not available yet.`;
  }

  if (action === "request_dispatch" && fact.providerOutcome === "queued") {
    return `Dispatch quote request for ${orderName} is queued. A courier quote is not available yet; refresh the order after provider confirmation.`;
  }

  if (action === "confirm_dispatch" && fact.providerOutcome === "confirmed" && shipment) {
    return `Courier dispatch is confirmed for ${orderName}. Tracking: ${shipment.trackingNumber}.`;
  }

  if (action === "request_dispatch" && shipment) {
    return `Dispatch requested for ${orderName}. Tracking: ${shipment.trackingNumber}.`;
  }

  if (action === "mark_preparing") return `${orderName} is now being prepared.`;
  if (action === "mark_ready") return `${orderName} is ready for dispatch.`;
  if (action === "complete_order") return `${orderName} is complete.`;

  return `${sellerOrderActionLabel(action)} for ${orderName}. Status: ${statusLabel(order.status)}.`;
}

function sellerOrderName(order: OrderRecord): string {
  return orderDisplayName(order);
}

function sellerOrderActionLabel(action: SellerOrderActionIntent): string {
  return {
    confirm_stock: "Order accepted",
    mark_preparing: "Marked preparing",
    mark_ready: "Marked ready",
    request_dispatch: "Dispatch requested",
    confirm_dispatch: "Dispatch confirmed",
    complete_order: "Order completed",
  }[action];
}

/** A general menu offers only confirmed features; without any, the reply is plain text. */
function confirmedFeatureMenu(body: string, choices: readonly FeatureChoice[]): WhatsAppOutboundMessageContent {
  const buttons = confirmedChoices(choices);
  return buttons.length > 0 ? interactiveButtons(body, buttons) : textInputPrompt(body);
}


function sellerActionMenuMessage(body: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: "Add product", title: "Add product" },
    { id: "View orders", title: "View orders" },
    { id: "View payouts", title: "View payouts" },
  ]);
}

function buyerActionMenuMessage(body: string): WhatsAppOutboundMessageContent {
  return confirmedFeatureMenu(body, [
    SHOP_PRODUCTS_CHOICE,
    { feature: "group_deals", id: "Group deals", title: "Group deals" },
    { feature: "order_tracking", id: "Track order", title: "Track order" },
  ]);
}

function clarificationMenuMessage(body: string): WhatsAppOutboundMessageContent {
  return textInputPrompt(body);
}

function buyerPaymentConfirmationMessage(body: string, orderNumber: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: `Track order ${orderNumber}`, title: "Track order" },
    { id: "Shop products", title: "Shop products" },
  ]);
}

function sellerPaymentConfirmationMessage(body: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: "View orders", title: "View orders" },
    { id: "View payouts", title: "View payouts" },
  ]);
}

function sellerOrdersRecoveryMessage(): WhatsAppOutboundMessageContent {
  return interactiveButtons("Choose an order from the list or refresh it.", [
    { id: "View orders", title: "Refresh orders" },
    { id: "Add product", title: "Add product" },
  ]);
}

function sellerOrdersEmptyMessage(): WhatsAppOutboundMessageContent {
  return interactiveButtons("No paid orders need your action right now. I will message you when a new paid order lands.", [
    { id: "Add product", title: "Add product" },
    { id: "View payouts", title: "View payouts" },
  ]);
}

function sellerOrderCompletedMessage(body: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: "View orders", title: "Other orders" },
    { id: "View payouts", title: "View payouts" },
  ]);
}

function sellerCustomersRecoveryMessage(): WhatsAppOutboundMessageContent {
  return interactiveButtons("Choose a customer from the list or refresh it.", [
    { id: "list", title: "Refresh customers" },
    { id: "View orders", title: "View orders" },
  ]);
}

function sellerFollowUpSentMessage(body: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: "list", title: "Other customers" },
    { id: "View orders", title: "View orders" },
  ]);
}

function reviewRecordedMessage(body: string): WhatsAppOutboundMessageContent {
  return buyerActionMenuMessage(body);
}

async function sellerCustomerReadReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; now: string; metadata: ChatMetadata; groundedResponseEnabled?: boolean; sellerCustomerResume?: boolean },
  readPlan: ConversationReadPlanResult,
): Promise<{
  sellerCustomers: SellerCustomersMetadata;
  state: string;
  outboundMessage: MessageEventRecord;
  merchant?: MerchantRecord;
  responseComposition?: GroundedBuyerDiscoveryResponse;
}> {
  const listExecution = readPlan.results.find((result) => result.tool === "list_seller_customers");
  const detailExecution = readPlan.results.find((result) => result.tool === "get_seller_customer");
  const context = readPlan.sellerCustomerContext;
  if (context?.list && listExecution?.status === "executed") {
    const empty = context.list.customers.length === 0;
    const body = empty
      ? "You have no customers yet. Customer reads will appear after buyers place orders."
      : "Choose a customer to view their purchase history and available follow-up actions.";
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerCustomerResponse({ purpose: empty ? "seller_customers_empty" : "seller_customer_list", fact: context.list, body })
      : undefined;
    return {
      sellerCustomers: empty ? { step: "completed" } : { step: "list", buyerIds: context.list.customers.map((customer) => customer.buyerId) },
      state: empty ? "seller_customers_empty" : "seller_customers_list",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        empty ? textInputPrompt(responseComposition?.body ?? body) : sellerCustomerFactListMessage(context.list, responseComposition?.body ?? body),
        input.now,
      ),
      merchant: context.merchant,
      responseComposition,
    };
  }
  if (context?.detail && detailExecution?.status === "executed") {
    const body = sellerCustomerFactDetailBody(context.detail, input.sellerCustomerResume ? "Resumed after checking this customer is still in your shop history." : undefined);
    const responseComposition = input.groundedResponseEnabled
      ? composeGroundedSellerCustomerResponse({ purpose: "seller_customer_detail", fact: context.detail, body })
      : undefined;
    const confirmation = input.metadata.sellerCustomers?.confirmation;
    const customer = context.merchant && confirmation && context.detail.buyerId === confirmation.buyerId
      ? await sellerCustomerForMerchant(db, context.merchant.id, context.detail.buyerId)
      : undefined;
    const previewBody = context.merchant && customer && confirmation
      ? sellerFollowUpBody(context.merchant, customer, confirmation.template)
      : undefined;
    const permission = customer && confirmation ? await sellerFollowUpPermission(db, customer, confirmation.template) : undefined;
    const canResumePreview = Boolean(customer && confirmation && previewBody && permission?.allowed
      && createHash("sha256").update(previewBody).digest("hex") === confirmation.messageDigest);
    return {
      sellerCustomers: canResumePreview
        ? { step: "preview", selectedBuyerId: context.detail.buyerId, lastTemplate: confirmation!.template, confirmation }
        : { step: "selected", selectedBuyerId: context.detail.buyerId },
      state: canResumePreview ? "seller_customer_follow_up_confirmation" : "seller_customers_selected",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        canResumePreview
          ? sellerFollowUpPreviewMessage(customer!, previewBody!, permission!.reason, confirmation!.token)
          : sellerCustomerFactDetailMessage(context.detail, responseComposition?.body ?? body),
        input.now,
      ),
      merchant: context.merchant,
      responseComposition,
    };
  }
  const execution = detailExecution ?? listExecution;
  const blocker = execution?.blocker ?? "verified_seller_customer_read_required";
  const selectionRequired = blocker === "seller_customer_reference_missing" || blocker === "seller_customer_reference_ambiguous";
  const body = selectionRequired
    ? "Choose a customer from the current merchant-scoped list, or send “customers” to refresh it."
    : "I can’t access a customer list for this account. No message was sent.";
  const responseComposition = input.groundedResponseEnabled
    ? composeGroundedSellerCustomerResponse({ purpose: selectionRequired ? "seller_customer_selection_required" : "seller_customer_access_denied", blocker, body })
    : undefined;
  return {
    sellerCustomers: { step: "completed" },
    state: selectionRequired ? "seller_customers_selection_required" : "seller_customers_access_denied",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, textInputPrompt(responseComposition?.body ?? body), input.now),
    merchant: context?.merchant,
    responseComposition,
  };
}

function trackingReferencePromptMessage(body = "Send your Neo order reference, like NEO-20260707-ABC123, from the buyer WhatsApp number."): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    ...confirmedChoices([SHOP_PRODUCTS_CHOICE]),
    { id: "menu", title: "Main menu" },
  ]);
}

function trackingAccessRecoveryMessage(body = "I could not open that order from this WhatsApp number. Check the reference and try again from the buyer WhatsApp number."): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: "Track order", title: "Try another order" },
    ...confirmedChoices([SHOP_PRODUCTS_CHOICE]),
  ]);
}

async function sellerCustomerListReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; now: string },
  merchant: MerchantRecord,
): Promise<{ sellerCustomers: SellerCustomersMetadata; state: string; outboundMessage: MessageEventRecord; merchant: MerchantRecord }> {
  const customers = (await sellerCustomersForMerchant(db, merchant.id)).slice(0, 5);

  if (customers.length === 0) {
    return {
      sellerCustomers: { step: "completed" },
      state: "seller_customers_empty",
      outboundMessage: await insertOutboundWhatsAppMessage(
        db,
        input.session,
        input.provider,
        interactiveButtons("No customers yet. Follow-up options will appear here after buyers place orders.", [
          { id: "Add product", title: "Add product" },
          { id: "View orders", title: "View orders" },
        ]),
        input.now,
      ),
      merchant,
    };
  }

  return {
    sellerCustomers: { step: "list", buyerIds: customers.map((customer) => customer.buyer.id) },
    state: "seller_customers_list",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerCustomerListMessage(customers), input.now),
    merchant,
  };
}

async function sellerCustomerSelectedReply(
  db: AppDatabase,
  input: { session: ChatSessionRecord; provider: WhatsAppProvider; now: string },
  merchant: MerchantRecord,
  customer: SellerCustomerRecord,
  prefix?: string,
): Promise<{ sellerCustomers: SellerCustomersMetadata; state: string; outboundMessage: MessageEventRecord; merchant: MerchantRecord }> {
  return {
    sellerCustomers: { step: "selected", selectedBuyerId: customer.buyer.id },
    state: "seller_customers_selected",
    outboundMessage: await insertOutboundWhatsAppMessage(db, input.session, input.provider, sellerCustomerDetailMessage(merchant, customer, prefix), input.now),
    merchant,
  };
}

async function sellerCustomerFromSelection(db: AppDatabase, merchantId: string, metadata: SellerCustomersMetadata, answer: string): Promise<SellerCustomerRecord | undefined> {
  const index = /^\d+$/.test(answer.trim()) ? Number(answer.trim()) - 1 : -1;
  const buyerId = index >= 0 ? metadata.buyerIds?.[index] : undefined;
  return buyerId ? await sellerCustomerForMerchant(db, merchantId, buyerId) : undefined;
}

function sellerFollowUpTemplateFromReply(answer: string, customer: SellerCustomerRecord): SellerFollowUpTemplate | undefined {
  if (answer === "payment_reminder" && customer.unpaidOrders > 0) {
    return "payment_reminder";
  }

  if (answer === "thank_you" || answer === "fresh_stock") {
    return answer;
  }

  return undefined;
}

function sellerFollowUpTemplateIntent(answer: string): SellerFollowUpTemplate | undefined {
  const normalized = answer.trim().toLowerCase();
  return normalized === "payment_reminder" || normalized === "thank_you" || normalized === "fresh_stock" ? normalized : undefined;
}

function canRequestSellerDispatch(merchant: MerchantRecord, order: OrderRecord): boolean {
  return Boolean(merchant.pickupAddressId && order.deliveryAddressId);
}

function sellerDispatchBlockedCopy(merchant: MerchantRecord, order: OrderRecord): string {
  if (!merchant.pickupAddressId && !order.deliveryAddressId) {
    return "Add a merchant pickup address and ask the buyer to confirm the delivery address before requesting dispatch.";
  }

  if (!merchant.pickupAddressId) {
    return "Add a merchant pickup address before requesting dispatch.";
  }

  if (!order.deliveryAddressId) {
    return "Delivery address is missing for this order. Ask the buyer to complete web checkout or confirm the address in WhatsApp.";
  }

  return "Dispatch is not ready yet.";
}

function paymentInstructionMessage(recommendation: BuyerRecommendation, order: OrderRecord, payment: PaymentRecord, expiresAt: string): WhatsAppOutboundMessageContent {
  if (payment.checkoutUrl) {
    return paymentCheckoutUrlMessage(paymentInstructionBody(recommendation, order, payment, expiresAt), payment.checkoutUrl);
  }

  return paymentActionMessage(paymentInstructionBody(recommendation, order, payment, expiresAt), order.orderNumber);
}

function paymentInitializationQueuedMessage(order: OrderRecord): WhatsAppOutboundMessageContent {
  return `${orderDisplayName(order)} is awaiting payment. Neo is preparing a temporary bank-transfer account through the selected provider. We will send the verified account and exact amount here; do not pay any account sent elsewhere. Your order will be confirmed after the provider confirms payment.`;
}

function repeatPaymentInstructionMessage(order: OrderRecord, payment: PaymentRecord): WhatsAppOutboundMessageContent {
  if (payment.checkoutUrl) {
    return paymentCheckoutUrlMessage(repeatPaymentInstructionBody(order, payment), payment.checkoutUrl);
  }

  return paymentActionMessage(repeatPaymentInstructionBody(order, payment), order.orderNumber);
}

function paymentCheckoutUrlMessage(body: string, checkoutUrl: string): WhatsAppOutboundMessageContent {
  return {
    messageType: "interactive",
    body,
    interactive: {
      type: "cta_url",
      body,
      buttonText: "Pay securely",
      url: checkoutUrl,
    },
  };
}

function paymentActionMessage(body: string, orderNumber: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: `Track order ${orderNumber}`, title: "Check payment" },
    { id: "Get help", title: "Get help" },
  ]);
}

function paymentPendingReply(action: ConversationAction | undefined): WhatsAppOutboundMessageContent | undefined {
  if (action === "payment_mark_paid") {
    return interactiveButtons("We haven’t received provider confirmation yet. If you already paid, upload the transfer receipt once. Please don’t pay again while it is checked.", [
      { id: "Payment help", title: "Payment help" },
      { id: "Track order", title: "Track order" },
    ]);
  }

  if (action === "share_group_deal") {
    return interactiveButtons("Share this product in your group. Friends can message Neo with the product name to join.", [
      { id: "Group deals", title: "Group deals" },
      { id: "Shop products", title: "Shop products" },
    ]);
  }

  return undefined;
}

function orderNumberFromTrackingRequest(body: string | undefined): string | undefined {
  const match = body?.match(/\b(NEO-\d{8}-[A-Z0-9]+)\b/i);
  return match?.[1]?.toUpperCase();
}

function buyerOrderRemedyRequest(body: string | undefined): "cancel_order" | "request_refund" | undefined {
  const value = body?.trim() ?? "";
  if (/\b(?:cancel|stop)\b[\s\S]{0,40}\border\b|\border\b[\s\S]{0,40}\b(?:cancel|stop)\b/i.test(value)) return "cancel_order";
  if (/\b(?:refund|money\s+back)\b/i.test(value)) return "request_refund";
  return undefined;
}

function ratingFromReview(body: string | undefined): number | undefined {
  const match = body?.match(/\b([1-5])\s*(?:\/\s*5|stars?)\b/i);
  return match ? Number(match[1]) : undefined;
}

function reviewComment(body: string | undefined): string | undefined {
  if (/^\s*[1-5]\s*stars?\s+for\s+NEO-\d{8}-[A-Z0-9]+\s*$/i.test(body ?? "")) return undefined;
  const comment = body?.replace(/\b[1-5]\s*(?:\/\s*5|stars?)[.!,:;-]*\s*/i, "").trim();
  return comment || undefined;
}

function isGroupDealSearch(body: string): boolean {
  return /\bgroup\s+(?:buys?|deals?)\b/i.test(body) || inOrderOnOneLine(body, /\b(?:buy|famil(?:y|ies))\b/i, /\btogether\b/i);
}

function groupDealJoinRequest(body: string | undefined): string | undefined {
  const match = body?.trim().match(/^join_group_deal:([A-Z0-9-]{2,80})$/i);
  return match?.[1]?.toUpperCase();
}

function groupDealBody(page: GroupDealPage): string {
  const storeName = buyerFacingStoreName(page.store.name);
  const shop = page.merchant.verificationStatus === "verified" ? `✓ ${storeName}` : storeName;
  return `${page.deal.title} from ${shop}: group price ${formatNaira(page.deal.discountedPrice)} (regular ${formatNaira(page.deal.regularPrice)}). ${page.remainingToSuccess} more ${page.remainingToSuccess === 1 ? "buyer is" : "buyers are"} needed. Ends ${new Date(page.deal.deadlineAt).toLocaleString("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" })}.`;
}

function groupDealMessage(page: GroupDealPage, _appUrl: string | undefined, body = groupDealBody(page)): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: `join_group_deal:${page.deal.code}`, title: "Join group deal" },
    { id: "Group deals", title: "Other deals" },
  ]);
}

function groupDealConfirmationMessage(
  action: PendingActionRecord<PendingGroupDealParticipationPayload>,
  body: string,
): WhatsAppOutboundMessageContent {
  return interactiveButtons(body, [
    { id: pendingGroupDealParticipationConfirmationId(action), title: "Confirm join" },
    { id: "Group deals", title: "Not now" },
  ]);
}

function selectedProductResponseFact(selected: BuyerRecommendation, sourceId: string): GroundedResponseFact {
  return {
    source: "session",
    sourceId,
    kind: "selected_product",
    value: {
      productId: selected.productId,
      variantId: selected.variantId,
      title: selected.title,
      price: selected.price,
      availableForSale: selected.availableForSale,
      merchantId: selected.merchantId,
      storeId: selected.storeId,
    },
  };
}

function maybeGroundedWorkflowResponse(enabled: boolean, input: GroundedWorkflowResponseInput): GroundedBuyerDiscoveryResponse | undefined {
  return enabled ? composeGroundedWorkflowResponse(input) : undefined;
}

function pendingCheckoutResponseFact(action: PendingActionRecord<PendingPlaceOrderPayload>, kind: string): GroundedResponseFact {
  return {
    source: "session",
    sourceId: action.id,
    kind,
    value: {
      actionId: action.id,
      actionType: action.actionType,
      status: action.status,
      expiresAt: action.expiresAt,
      cartId: action.payload.cartId,
      cartVersion: action.payload.cartVersion,
      itemCount: pendingOrderItems(action.payload).reduce((sum, item) => sum + item.quantity, 0),
      productCount: pendingOrderItems(action.payload).length,
      total: action.payload.total,
      currency: action.payload.currency,
    },
  };
}

function orderPaymentResponseFacts(order: OrderRecord, payment: PaymentRecord): GroundedResponseFact[] {
  return [
    {
      source: "tool",
      sourceId: "create_order",
      kind: "order",
      value: { orderId: order.id, orderNumber: order.orderNumber, status: order.status, total: order.total, currency: order.currency },
    },
    {
      source: "tool",
      sourceId: "initiate_payment",
      kind: "payment",
      value: {
        paymentId: payment.id,
        status: payment.status,
        provider: payment.provider,
        amount: payment.amount,
        currency: payment.currency,
        checkoutUrlAvailable: Boolean(payment.checkoutUrl),
      },
    },
  ];
}

function groupDealResponseFact(page: GroupDealPage, query: string): GroundedResponseFact {
  return {
    source: "tool",
    sourceId: "search_active_group_deals",
    kind: "active_group_deal",
    value: {
      query,
      dealId: page.deal.id,
      code: page.deal.code,
      title: page.deal.title,
      regularPrice: page.deal.regularPrice,
      discountedPrice: page.deal.discountedPrice,
      currency: page.deal.currency,
      remainingToSuccess: page.remainingToSuccess,
      deadlineAt: page.deal.deadlineAt,
      status: page.deal.status,
      productId: page.product.id,
      variantId: page.deal.productVariantId,
      availableForSale: page.product.availableForSale,
      storeId: page.store.id,
      storeName: page.store.name,
      merchantId: page.merchant.id,
      merchantName: page.merchant.businessName,
      merchantVerificationStatus: page.merchant.verificationStatus,
    },
  };
}

function securePageMessage(body: string, buttonText: string, path: string, appUrl: string | undefined): WhatsAppOutboundMessageContent {
  const base = optional(appUrl);
  return base
    ? ctaUrlMessage(body, buttonText, new URL(path, base).toString())
    : textInputPrompt(body);
}

function ctaUrlMessage(body: string, buttonText: string, url: string): WhatsAppOutboundMessageContent {
  return {
    messageType: "interactive",
    body,
    interactive: {
      type: "cta_url",
      body,
      buttonText,
      url,
    },
  };
}

function trackingLink(appUrl: string | undefined, path: string): string {
  const baseUrl = optional(appUrl);
  return baseUrl ? new URL(path, baseUrl).toString() : path;
}

function buyerSelectionIndex(answer: string | undefined, plannedSelectionIndex: number | undefined): number | undefined {
  if (plannedSelectionIndex && plannedSelectionIndex > 0) {
    return Math.trunc(plannedSelectionIndex);
  }

  const normalized = answer?.trim().toLowerCase();
  if (!normalized) return undefined;

  const numeric = normalized.match(/^(?:(?:option|number|no\.?|pick|choose)\s*)?(\d+)(?:st|nd|rd|th)?(?:\s+(?:one|option))?$/);
  if (numeric?.[1]) return Number(numeric[1]);

  const ordinals: Record<string, number> = {
    first: 1,
    second: 2,
    third: 3,
    fourth: 4,
    fifth: 5,
    sixth: 6,
    seventh: 7,
    eighth: 8,
    ninth: 9,
    tenth: 10,
  };
  const ordinal = normalized.match(/^(?:the\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)(?:\s+(?:one|option))?$/);
  return ordinal?.[1] ? ordinals[ordinal[1]] : undefined;
}

/** Only Paystack is wired for payment inside WhatsApp; checkout refuses every other provider before creating anything. */
function supportsInWhatsAppPayment(provider: PaymentProvider | undefined): boolean {
  return provider?.name === "paystack";
}

function textInputPrompt(body: string): WhatsAppOutboundMessageContent {
  return {
    messageType: "text",
    body,
  };
}

function privacyDeletionActionFact(
  session: Pick<ChatSessionRecord, "id" | "userId">,
  userId: string,
  request: PrivacyRequestRecord,
  duplicate: boolean,
): PrivacyDeletionActionFact {
  return {
    authorization: {
      kind: "verified_identity",
      chatSessionId: session.id,
      sessionUserId: session.userId ?? userId,
      actorUserId: userId,
      subjectUserId: userId,
    },
    privacyRequestId: request.id,
    confirmationReference: request.confirmationCode,
    status: request.status === "in_review" ? "in_review" : "pending",
    duplicate,
    expectedHandling: "admin_review_required",
    retentionDisclosure: "Some transaction, dispute, fraud-prevention, audit, or legal records may need to be retained.",
  };
}

function privacyChannelOutcomeMessage(outcome: PrivacyChannelOutcome): WhatsAppOutboundMessageContent {
  return outcome.actions.length > 0
    ? interactiveButtons(outcome.body, outcome.actions)
    : textInputPrompt(outcome.body);
}

function supportChannelOutcomeMessage(outcome: SupportChannelOutcome): WhatsAppOutboundMessageContent {
  return outcome.actions.length > 0
    ? interactiveButtons(outcome.body, outcome.actions)
    : textInputPrompt(outcome.body);
}

function orderRemedyChannelOutcomeMessage(outcome: OrderRemedyChannelOutcome): WhatsAppOutboundMessageContent {
  return outcome.actions.length > 0
    ? interactiveButtons(outcome.body, outcome.actions)
    : textInputPrompt(outcome.body);
}

function responseBodyForContent(content: WhatsAppOutboundMessageContent): string {
  const body = typeof content === "string" ? content : content.body ?? content.interactive?.body;
  if (!body) throw new Error("Grounded response content requires a body.");
  return body;
}

function responseSurfaceForContent(content: WhatsAppOutboundMessageContent): GroundedBuyerDiscoveryResponse["surface"] {
  if (typeof content === "string") return "text";
  if (content.messageType === "image") return "image";
  const type = content.interactive?.type;
  if (type === "cta_url") return "cta_url";
  if (type === "flow") return "flow";
  if (type === "product_list") return "product_list";
  if (type === "list") return "option_list";
  if (type === "button") return "buttons";
  return "text";
}

/** Typed commands that keep their own meaning while a saved request is waiting for details. */
function leavesSavedRequestPrompt(body: string | undefined): boolean {
  return Boolean(parseNotificationCommand(body) || parsePendingActionConfirmation(body) || parsePendingPrivacyDeletionConfirmation(body)
    || parsePendingPrivacyDeletionCancellation(body) || parsePendingOrderRemedyConfirmation(body)
    || parsePendingGroupDealParticipationConfirmation(body) || buyerOrderRemedyRequest(body) || isPrivacyDeletionStatusRequest(body, undefined))
    || /^\s*(?:menu|help|checkout|check out|pay|cart|orders?|view (?:my )?(?:cart|orders?)|my (?:cart|orders?)|track(?: my)? order)\b/i.test(body ?? "");
}

function savedRequestMessage(saved: { replyText: string; controls: { id: string; title: string }[] }): WhatsAppOutboundMessageContent {
  if (!saved.controls.length) return textInputPrompt(saved.replyText);
  return saved.controls.length <= 3 ? interactiveButtons(saved.replyText, saved.controls)
    : interactiveList(saved.replyText, "Choose", [{ rows: saved.controls }]);
}

function interactiveButtons(body: string, buttons: { id: string; title: string }[], footerText?: string): WhatsAppOutboundMessageContent {
  return {
    messageType: "interactive",
    body,
    interactive: {
      type: "button",
      body,
      footerText,
      buttons,
    },
  };
}

function interactiveList(
  body: string,
  buttonText: string,
  sections: { title?: string; rows: { id: string; title: string; description?: string }[] }[],
): WhatsAppOutboundMessageContent {
  return {
    messageType: "interactive",
    body,
    interactive: {
      type: "list",
      body,
      buttonText,
      sections,
    },
  };
}

function whatsappFlowMessage(
  body: string,
  buttonText: string,
  flowId: string,
  flowToken: string,
  screen: string,
  footerText?: string,
  deliveryFailureFallback?: WhatsAppOutboundMessagePayload,
): WhatsAppOutboundMessageContent {
  return {
    messageType: "interactive",
    body,
    interactive: { type: "flow", body, buttonText, flowId, flowToken, screen, footerText },
    ...(deliveryFailureFallback ? { deliveryFailureFallback } : {}),
  };
}

function addressFlowFailureFallbackMessage(cartDescription: string): WhatsAppOutboundMessagePayload {
  const body = `I received your cart: ${cartDescription}. The delivery form could not open, but your cart is saved.`;
  return {
    messageType: "interactive",
    body,
    interactive: {
      type: "button",
      body,
      buttons: [
        { id: "I sent the cart", title: "Try address again" },
        { id: "Get help", title: "Get help" },
      ],
    },
  };
}

function checkoutFlowFailureFallbackMessage(cartDescription: string): WhatsAppOutboundMessageContent {
  return interactiveButtons(
    `Checkout couldn't open.\n\nYour cart is saved: ${cartDescription}.`,
    [
      { id: "Resume checkout", title: "Resume Checkout" },
      { id: "Get help", title: "Get Help" },
    ],
  );
}

function whatsappDataExchangeFlowMessage(body: string, buttonText: string, flowId: string, flowToken: string, screen: string, footerText?: string): WhatsAppOutboundMessageContent {
  return {
    messageType: "interactive",
    body,
    interactive: { type: "flow", body, buttonText, flowId, flowToken, screen, flowAction: "data_exchange", footerText },
  };
}

const WHATSAPP_FLOW_TENANT_ID = "neo";

const WHATSAPP_FLOW_DOMAIN = "commerce";

function deliveryAddressFlowToken(input: {
  secret?: string;
  session: ChatSessionRecord;
  user: UserRecord;
  subjectType: WhatsAppFlowSubjectType;
  subjectId: string;
  legacyToken: string;
  now: string;
}): string {
  if (!optional(input.secret)) return input.legacyToken;
  const issuedAt = new Date(input.now);
  const expiresAt = new Date(issuedAt.getTime() + DELIVERY_ADDRESS_FLOW_CONTRACT.tokenTtlSeconds * 1_000);
  return issueWhatsAppFlowToken({
    secret: input.secret!,
    claims: {
      tenantId: WHATSAPP_FLOW_TENANT_ID,
      domain: WHATSAPP_FLOW_DOMAIN,
      flowKey: DELIVERY_ADDRESS_FLOW_KEY,
      flowVersion: DELIVERY_ADDRESS_FLOW_CONTRACT.version,
      screen: DELIVERY_ADDRESS_FLOW_CONTRACT.startScreen,
      actorUserId: input.user.id,
      chatSessionId: input.session.id,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    },
  });
}

function paymentMethodFlowToken(input: {
  secret: string;
  session: ChatSessionRecord;
  user: UserRecord;
  action: PendingActionRecord<PendingPlaceOrderPayload>;
  now: string;
}): string {
  const issuedAt = new Date(input.now);
  const expiresAt = new Date(Math.min(
    issuedAt.getTime() + PAYMENT_METHOD_FLOW_CONTRACT.tokenTtlSeconds * 1_000,
    Date.parse(input.action.expiresAt),
  ));
  return issueWhatsAppFlowToken({
    secret: input.secret,
    claims: {
      tenantId: WHATSAPP_FLOW_TENANT_ID,
      domain: WHATSAPP_FLOW_DOMAIN,
      flowKey: PAYMENT_METHOD_FLOW_KEY,
      flowVersion: PAYMENT_METHOD_FLOW_CONTRACT.version,
      screen: PAYMENT_METHOD_FLOW_CONTRACT.startScreen,
      actorUserId: input.user.id,
      chatSessionId: input.session.id,
      subjectType: "pending_action",
      subjectId: input.action.id,
      pendingActionId: input.action.id,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    },
  });
}

function sellerIdentityFlowToken(input: { secret: string; session: ChatSessionRecord; user: UserRecord; merchantId: string; now: string }): string {
  const issuedAt = new Date(input.now);
  return issueWhatsAppFlowToken({
    secret: input.secret,
    claims: {
      tenantId: WHATSAPP_FLOW_TENANT_ID,
      domain: WHATSAPP_FLOW_DOMAIN,
      flowKey: SELLER_IDENTITY_FLOW_KEY,
      flowVersion: SELLER_IDENTITY_FLOW_CONTRACT.version,
      screen: SELLER_IDENTITY_FLOW_CONTRACT.startScreen,
      actorUserId: input.user.id,
      chatSessionId: input.session.id,
      subjectType: "merchant",
      subjectId: input.merchantId,
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + SELLER_IDENTITY_FLOW_CONTRACT.tokenTtlSeconds * 1_000).toISOString(),
    },
  });
}

async function validateInboundDeliveryAddressFlow(
  db: AppDatabase,
  input: {
    response: Record<string, string>;
    session?: ChatSessionRecord;
    tokenSecret?: string;
    now: string;
  },
): Promise<ValidatedDeliveryAddressFlowResponse> {
  const validated = validateDeliveryAddressFlowResponse(input.response);
  const session = input.session;
  if (!session) {
    throw new WhatsAppFlowTokenError("token_binding_mismatch", "Delivery-address Flow completion has no active WhatsApp session.");
  }
  const currentUser = await findUserByPhoneNumber(db, session.phoneNumber);
  if (!currentUser || (session.userId && session.userId !== currentUser.id)) {
    throw new WhatsAppFlowTokenError("token_binding_mismatch", "Delivery-address Flow actor does not match the active WhatsApp session.");
  }

  const metadata = activeConversationMetadata(readChatMetadata(session), session.lastMessageAt, input.now).buyerDiscovery;
  const subject = metadata?.pendingGroupDealCode
    ? { type: "group_deal" as const, id: metadata.pendingGroupDealCode }
    : metadata?.pendingCatalogOrder?.cartId
      ? { type: "cart" as const, id: metadata.pendingCatalogOrder.cartId }
      : undefined;
  if (!subject || metadata?.step !== "address") {
    throw new WhatsAppFlowTokenError("token_binding_mismatch", "Delivery-address Flow subject does not match an active address checkpoint.");
  }

  const token = validated.response.flow_token;
  if (token?.startsWith("wft1.")) {
    verifyWhatsAppFlowToken({
      token,
      secret: required(input.tokenSecret, "WhatsApp Flow token secret"),
      expected: {
        tenantId: WHATSAPP_FLOW_TENANT_ID,
        domain: WHATSAPP_FLOW_DOMAIN,
        flowKey: DELIVERY_ADDRESS_FLOW_KEY,
        flowVersion: validated.contract.version,
        screen: validated.contract.startScreen,
        actorUserId: currentUser.id,
        chatSessionId: session.id,
        subjectType: subject.type,
        subjectId: subject.id,
      },
      now: new Date(input.now),
    });
    return validated.response;
  }

  if (!validated.legacy) {
    throw new WhatsAppFlowTokenError("malformed_token", "Versioned delivery-address Flow completion requires an authenticated Flow token.");
  }
  if (!token) {
    throw new WhatsAppFlowTokenError("malformed_token", "Legacy delivery-address Flow completion requires its original Flow token.");
  }
  if (Date.parse(input.now) >= Date.parse(session.lastMessageAt) + validated.contract.tokenTtlSeconds * 1_000) {
    throw new WhatsAppFlowTokenError("expired_token", "Legacy delivery-address Flow checkpoint has expired.");
  }
  await validateLegacyDeliveryAddressFlowToken(db, {
    token,
    sessionId: session.id,
    subject,
    metadata,
    now: input.now,
  });
  return validated.response;
}

async function validateInboundPaymentMethodFlow(
  db: AppDatabase,
  input: { response: Record<string, string>; session?: ChatSessionRecord; tokenSecret?: string; now: string },
): Promise<ValidatedPaymentMethodFlowResponse> {
  const validated = validatePaymentMethodFlowResponse(input.response);
  const session = input.session;
  if (!session) throw new WhatsAppFlowTokenError("token_binding_mismatch", "Payment-method Flow completion has no active WhatsApp session.");
  const currentUser = await findUserByPhoneNumber(db, session.phoneNumber);
  if (!currentUser || (session.userId && session.userId !== currentUser.id)) {
    throw new WhatsAppFlowTokenError("token_binding_mismatch", "Payment-method Flow actor does not match the active WhatsApp session.");
  }
  const metadata = activeConversationMetadata(readChatMetadata(session), session.lastMessageAt, input.now).buyerDiscovery;
  if (metadata?.step !== "payment" || !metadata.pendingActionId) {
    throw new WhatsAppFlowTokenError("token_binding_mismatch", "Payment-method Flow subject does not match an active checkout checkpoint.");
  }
  const action = await getPendingAction<PendingPlaceOrderPayload>(db, metadata.pendingActionId);
  if (action.chatSessionId !== session.id
    || action.actorUserId !== currentUser.id
    || action.payload.buyerId !== currentUser.id
    || action.status !== "awaiting_confirmation") {
    throw new WhatsAppFlowTokenError("token_binding_mismatch", "Payment-method Flow pending action does not match the active buyer checkout.");
  }
  verifyWhatsAppFlowToken({
    token: validated.response.flow_token,
    secret: required(input.tokenSecret, "WhatsApp Flow token secret"),
    expected: {
      tenantId: WHATSAPP_FLOW_TENANT_ID,
      domain: WHATSAPP_FLOW_DOMAIN,
      flowKey: PAYMENT_METHOD_FLOW_KEY,
      flowVersion: validated.contract.version,
      screen: validated.contract.startScreen,
      actorUserId: currentUser.id,
      chatSessionId: session.id,
      subjectType: "pending_action",
      subjectId: action.id,
      pendingActionId: action.id,
    },
    now: new Date(input.now),
  });
  return validated.response;
}

async function validateLegacyDeliveryAddressFlowToken(
  db: AppDatabase,
  input: {
    token: string;
    sessionId: string;
    subject: { type: WhatsAppFlowSubjectType; id: string };
    metadata: BuyerDiscoveryMetadata;
    now: string;
  },
): Promise<void> {
  const cartMatch = input.token.match(/^address:([^:]+):([^:]+)$/);
  if (cartMatch) {
    if (input.subject.type !== "cart" || cartMatch[1] !== input.sessionId || cartMatch[2] !== input.metadata.pendingCatalogOrder?.variantId) {
      throw new WhatsAppFlowTokenError("token_binding_mismatch", "Legacy delivery-address Flow token does not match the active cart checkpoint.");
    }
    return;
  }

  const groupDealMatch = input.token.match(/^group-deal-address:([^:]+):([^:]+)$/);
  if (groupDealMatch) {
    const page = input.subject.type === "group_deal"
      ? await groupDealPageByCode(db, input.subject.id, { now: new Date(input.now) })
      : undefined;
    if (!page || groupDealMatch[1] !== input.sessionId || groupDealMatch[2] !== page.deal.id) {
      throw new WhatsAppFlowTokenError("token_binding_mismatch", "Legacy delivery-address Flow token does not match the active group-deal checkpoint.");
    }
    return;
  }

  throw new WhatsAppFlowTokenError("malformed_token", "Legacy delivery-address Flow token is malformed.");
}

async function recordFlowSubmission(
  db: AppDatabase,
  input: {
    providerMessageId: string;
    flowId?: string;
    flowToken?: string;
    flowType: "address" | "payment_method" | "verification" | "buyer_checkout";
    flowSessionId?: string;
    contractVersion?: string;
    screen?: string;
    subjectType?: string;
    subjectId?: string;
    resultDigest?: string;
    expiresAt?: string;
    userId: string;
    merchantId?: string;
    addressId?: string;
    status: string;
    payload: Record<string, string>;
    now: string;
  },
): Promise<void> {
  const redactedPayload = {
    ...input.payload,
    ...(input.payload.flow_token ? { flow_token: "[REDACTED FLOW TOKEN]" } : {}),
  };
  await db.execute(
    `INSERT INTO whatsapp_flow_submissions
      (id, provider_message_id, flow_id, flow_token, flow_type, user_id, merchant_id, address_id, status, payload_redacted_json,
       flow_session_id, contract_version, screen, subject_type, subject_id, result_digest, expires_at, completed_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)`,
    [randomUUID(), input.providerMessageId, input.flowId ?? null, input.flowToken ? digestWhatsAppFlowToken(input.flowToken) : null, input.flowType,
      input.userId, input.merchantId ?? null, input.addressId ?? null, input.status, JSON.stringify(redactedPayload), input.flowSessionId ?? null,
      input.contractVersion ?? null, input.screen ?? null, input.subjectType ?? null, input.subjectId ?? null, input.resultDigest ?? null,
      input.expiresAt ?? null, input.flowType === "buyer_checkout" ? input.now : null, input.now, input.now],
  );
}

function paymentExpiry(now: string): string {
  return new Date(Date.parse(now) + 30 * 60 * 1000).toISOString();
}

function paymentInstructionBody(recommendation: BuyerRecommendation, order: OrderRecord, payment: PaymentRecord, expiresAt: string): string {
  const displayName = orderDisplayName(order);
  if (payment.checkoutUrl) {
    return [
      `${displayName} is awaiting payment.`,
      `We’re waiting for your payment of ${formatNaira(payment.amount)}.`,
      `${recommendation.title} from ${shopTrustLabel(recommendation)}.`,
      `Pay through Neo's secure checkout before ${formatPaymentExpiry(expiresAt)}.`,
      `Reference: ${payment.neoReference}. We'll confirm your payment and order here once the provider verifies it.`,
    ].join("\n");
  }

  return [
    `${displayName} is awaiting payment.`,
    `We’re waiting for your payment of ${formatNaira(payment.amount)}.`,
    `${recommendation.title} from ${shopTrustLabel(recommendation)}.`,
    `Pay by bank transfer before ${formatPaymentExpiry(expiresAt)}.`,
    `Bank: ${payment.bankName ?? "Neo collections"}. Account: ${payment.virtualAccountNumber ?? payment.providerReference}. Name: ${payment.accountName ?? "Neo"}.`,
    `Use reference ${payment.neoReference}. We'll confirm your payment and order here once the provider verifies it.`,
  ].join("\n");
}

function repeatPaymentInstructionBody(order: OrderRecord, payment: PaymentRecord): string {
  const displayName = orderDisplayName(order);
  if (payment.checkoutUrl) {
    return [
      `We’re waiting for your payment of ${formatNaira(payment.amount)}.`,
      `${displayName}. Pay through Neo's secure checkout.`,
      `Use reference ${payment.neoReference}.`,
    ].join("\n");
  }

  return [
    `We’re waiting for your payment of ${formatNaira(payment.amount)}.`,
    `${displayName}. Pay to ${payment.bankName ?? "Neo collections"} ${payment.virtualAccountNumber ?? payment.providerReference}.`,
    `Use reference ${payment.neoReference}.`,
  ].join("\n");
}

function paymentConfirmationBody(order: OrderRecord, payment: PaymentRecord): string {
  const displayName = orderDisplayName(order);
  return `Payment confirmed. We received ${formatNaira(payment.amount)} for ${displayName}.\n${displayName} is now confirmed. We’ll update you when the seller accepts it.`;
}

function sellerPaymentConfirmationBody(order: OrderRecord, payment: PaymentRecord): string {
  return `Payment confirmed for ${sellerOrderName(order)}: ${formatNaira(payment.amount)} received. Prepare it for dispatch.`;
}

function formatPaymentExpiry(expiresAt: string): string {
  return new Intl.DateTimeFormat("en-NG", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "Africa/Lagos",
  }).format(new Date(expiresAt));
}

function recommendationListSummary(recommendation: BuyerRecommendation): string {
  return [
    formatNaira(recommendation.price),
    shopTrustLabel(recommendation),
    variantSummary(recommendation),
    recommendation.forgettableSavedIntentIds?.length ? "Saved preference match" : recommendation.whySuggested ? "Purchase-history match" : undefined,
  ].filter(Boolean).join(" · ");
}

function shopTrustLabel(recommendation: BuyerRecommendation): string {
  const storeName = buyerFacingStoreName(recommendation.storeName);
  return recommendation.merchantVerificationStatus === "verified"
    ? `✓ ${storeName}`
    : storeName;
}

function variantSummary(recommendation: BuyerRecommendation): string | undefined {
  const attributes = Object.entries(recommendation.variantAttributes)
    .filter(([, value]) => optional(value))
    .map(([key, value]) => `${titleCase(key)}: ${titleCase(value)}`);

  return attributes.length > 0 ? attributes.join(", ") : /^default$/i.test(recommendation.variantName) ? undefined : recommendation.variantName;
}

function indexOfLowest<T>(values: T[], score: (value: T) => number): number {
  return values.reduce((best, value, index) => (score(value) < score(values[best] ?? value) ? index : best), 0);
}

function indexOfHighest<T>(values: T[], score: (value: T) => number, skipIndex: number): number {
  return values.reduce((best, value, index) => {
    if (index === skipIndex) return best;
    if (best === skipIndex || score(value) > score(values[best] ?? value)) return index;
    return best;
  }, 0);
}
