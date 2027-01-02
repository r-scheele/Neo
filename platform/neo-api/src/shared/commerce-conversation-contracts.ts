import type { TurnContinuityState } from "./conversation-continuity";
import type { TurnCapabilityId } from "./turn-capabilities";
import type { AssistantTurnRunner } from "./assistant-turn";
import { type DisputeType } from "./domain";
import { type CatalogueSearchResult } from "../commerce/catalog";
import { type MerchantRecord, type StoreRecord } from "../commerce/commerce";
import { type SellerFollowUpTemplate } from "../commerce/customers";
import { type ConversationReadPlanResult } from "./conversation-plan";
import { type SemanticTurnDelta } from "./conversation-policy";
import { type SellerOrderActionIntent } from "../commerce/seller-orders";
import { type CommerceSessionState, type ConversationEntities, type ConversationIntentDecision, type ConversationStateChange, type ConversationToolName } from "./conversation-state";
import type { MessageType, WhatsAppOutboundMessage, WhatsAppOutboundMessagePayload, MaybePromise } from "./whatsapp-contracts";
import type { PresentationOffer } from "./presentation";
import type { GreetingWriter } from "./conversation-greeting";
import type { ConversationalAct, ConversationalReplyChecker, ConversationalReplyWriter, ConversationHistory } from "./conversation-about-neo";

export type ChatRoleContext = "buyer" | "seller" | "unknown";

export type ChatIntent =
  | "seller_registration"
  | "product_creation"
  | "seller_payouts"
  | "seller_orders"
  | "seller_customers"
  | "buyer_discovery"
  | "order_tracking"
  | "privacy_request"
  | "unknown";

export type MessageDirection = "inbound" | "outbound";

export type ChatSessionRow = {
  id: string;
  channel: "whatsapp";
  user_id: string | null;
  phone_number: string;
  role_context: ChatRoleContext;
  current_intent: string | null;
  state: string;
  metadata_json: string | null;
  started_at: string;
  last_message_at: string;
  conversation_identity: string | null;
  platform_conversation_id: string | null;
  state_version: number;
  state_schema_version: number;
  automation_status: "active" | "paused";
  latest_processed_event_id: string | null;
  latest_processed_occurred_at: string | null;
  latest_processed_sequence: string | null;
  latest_processed_receipt_order: number | null;
};

export type MessageEventRow = {
  id: string;
  chat_session_id: string;
  provider: string;
  direction: MessageDirection;
  provider_message_id: string;
  message_type: MessageType;
  body: string | null;
  media_url: string | null;
  parsed_intent: string | null;
  ai_response_id: string | null;
  raw_payload: string | null;
  created_at: string;
};

export type WebhookEventRow = {
  message_event_id: string;
};

export type SellerRegistrationMetadata = {
  step: "business_name" | "category" | "pickup_area" | "payout_intent" | "shop_name" | "shop_name_confirm" | "completed";
  businessName?: string;
  category?: string;
  pickupArea?: string;
  payoutIntent?: string;
  merchantId?: string;
  storeId?: string;
  proposedShopName?: string;
  shopNameConfirmationId?: string;
};

export type ProductCreationMetadata = {
  step: "details" | "confirm" | "completed";
  checkpointId?: string;
  publishConfirmationFor?: string;
  title?: string;
  category?: string;
  description?: string;
  price?: number;
  stock?: number;
  imageUrl?: string;
  pendingImageUrl?: string;
  productId?: string;
  variantId?: string;
};

export type BuyerDiscoveryMetadata = {
  step: "results" | "selected" | "address" | "payment" | "confirm" | "ordered" | "paid";
  query?: string;
  /** The "Save request" button shown with a search that found nothing, the search and what the buyer typed (#976). */
  saveOffer?: { id: string; query: string; words?: string };
  recommendations?: BuyerRecommendation[];
  externalRecommendations?: ExternalBuyerRecommendation[];
  supplyDemandLedgerId?: string;
  selectedProductId?: string;
  selectedVariantId?: string;
  orderId?: string;
  orderNumber?: string;
  paymentId?: string;
  paymentReference?: string;
  paymentExpiresAt?: string;
  paymentMethod?: "bank_transfer";
  pendingCatalogOrder?: {
    cartId: string;
    cartVersion: number;
    catalogId: string;
    retailerId: string;
    variantId: string;
    quantity: number;
    items?: Array<{ retailerId: string; variantId: string; quantity: number }>;
  };
  pendingActionId?: string;
  checkoutDraftActionId?: string;
  pendingGroupDealCode?: string;
  pendingLocation?: { latitude: number; longitude: number; name?: string; address?: string };
  mixedCartRecovery?: {
    groups: Array<{
      storeId: string;
      merchantId: string;
      items: Array<{ variantId: string; quantity: number }>;
    }>;
  };
};

type OrderTrackingMetadata = {
  orderNumber: string;
};

export type BuyerReturnMetadata = {
  step: "claim" | "evidence" | "submitted";
  orderId: string;
  orderNumber: string;
  type: DisputeType;
  buyerClaim?: string;
  returnCaseId?: string;
};

export type SellerOrdersMetadata = {
  step: "list" | "selected" | "completed";
  orderIds?: string[];
  selectedOrderId?: string;
  selectedOrderNumber?: string;
  lastAction?: SellerOrderActionIntent;
  acceptanceConfirmation?: {
    token: string;
    orderId: string;
    orderNumber: string;
    expectedStatus: "paid";
    pickupAddressId: string;
  };
  dispatchConfirmation?: {
    token: string;
    orderId: string;
    orderNumber: string;
    expectedStatus: "ready_for_dispatch";
    quoteId: string;
    quoteUpdatedAt: string;
  };
};

export type SellerCustomersMetadata = {
  step: "list" | "selected" | "preview" | "sent" | "completed";
  buyerIds?: string[];
  selectedBuyerId?: string;
  lastTemplate?: SellerFollowUpTemplate;
  confirmation?: {
    token: string;
    buyerId: string;
    template: SellerFollowUpTemplate;
    messageDigest: string;
  };
};

type BuyerRetentionMetadata = {
  latestOrderId?: string;
  latestOrderNumber?: string;
  reorderCandidateToken?: string;
};

type ConversationPresentationMetadata = {
  greetingSequence?: number;
  /** The current category-browse offer rendered through the shared presentation engine, stored in existing session metadata. */
  categoryBrowseOffer?: PresentationOffer;
  /** The outbound message that showed the offer; any newer outbound message retires it. */
  categoryBrowseMessageId?: string;
  /** The last sent rows or buttons whose ids name no record; see commerce-bound-choices. */
  choiceOffer?: PresentationOffer;
  choiceMessageId?: string;
  /** Set when that offer is a greeting's Continue / Cancel. */
  choiceFromGreeting?: boolean;
  /** The offer a greeting's buttons were sent after. It stays usable under its own record check and expiry. */
  heldChoiceOffer?: PresentationOffer;
  /**
   * The last bound tap acted on, so a second tap repeats its replies instead of acting again. It holds message ids,
   * never reply text: a reply is rebuilt from the message's own record, which erasure already covers.
   */
  lastChoiceTap?: {
    controlId: string;
    label: string;
    stateVersion: number;
    at: string;
    messageIds: string[];
    /** The order the tap was about, and a digest of its card once the tap was handled. */
    orderId?: string;
    orderCard?: string;
  };
  /** The last publication card that was confirmed, so a later tap on it reports the product instead of running. */
  lastPublication?: { confirmation: string; productId: string; variantId: string; messageIds: string[] };
};

/**
 * Offers and the last tap are bookkeeping for taps, so they are left out wherever a conversation is copied elsewhere:
 * the planner's context and a support case's resume point.
 */
export function withoutBoundChoiceState<T extends ChatMetadata | undefined>(metadata: T): T {
  if (!metadata?.presentation) return metadata;
  const { choiceOffer, choiceMessageId, choiceFromGreeting, heldChoiceOffer, lastChoiceTap, lastPublication, ...presentation } = metadata.presentation;
  return { ...metadata, presentation };
}

export type ChatMetadata = {
  /** Pointers to the records last shown, so “that one” can be followed. No labels or message text. */
  turnContinuity?: TurnContinuityState;
  /** Native only: short redacted lines of what was asked and which tool was chosen. */
  plannerTurns?: PlannerTurns;
  listingPrice?: {
    userId: string; routeId: string; tenantId: string; expiresAt: number;
    target?: { reference: string; version: number };
    review?: { id: string; priceKobo: number };
  };
  personalSalePrompt?: "intent" | "private";
  saleCancel?: {
    id: string; expiresAt: number;
    /** Something else was started since, so a loose “make it 330k” may not be about this sale. Its buttons still work. */
    paused?: boolean;
    draft?: {
      userId: string; tenantId: string; routeId: string; sources: string[]; actions: string[];
      reference?: string; version?: number; addingPhoto: boolean;
    };
  };
  pendingItemPhoto?: { mediaId: string; userId: string; tenantId: string; routeId: string; expiresAt: number };
  /** The next typed message may add details to a saved request under review. */
  savedRequestPrompt?: string;
  sellerRegistration?: SellerRegistrationMetadata;
  productCreation?: ProductCreationMetadata;
  sellerOrders?: SellerOrdersMetadata;
  sellerCustomers?: SellerCustomersMetadata;
  buyerDiscovery?: BuyerDiscoveryMetadata;
  orderTracking?: OrderTrackingMetadata;
  buyerReturn?: BuyerReturnMetadata;
  buyerRetention?: BuyerRetentionMetadata;
  presentation?: ConversationPresentationMetadata;
  commerceState?: CommerceSessionState;
};

export type CatalogueDraft = {
  title: string;
  category: string;
  description: string;
  price: number;
  stock: number;
  imageUrl?: string;
};

export type BuyerRecommendation = {
  label: "Best value" | "In stock" | "Popular";
  productId: string;
  variantId: string;
  storeId: string;
  merchantId: string;
  title: string;
  variantName: string;
  variantAttributes: Record<string, string>;
  price: number;
  availableForSale: number;
  storeName: string;
  merchantName: string;
  merchantVerificationStatus: CatalogueSearchResult["merchantVerificationStatus"];
  imageUrl?: string;
  whySuggested?: string;
  forgettableSavedIntentIds?: string[];
};

export type ExternalBuyerRecommendation = {
  supplyOfferId: string;
  providerLabel: string;
  title: string;
  attributes: Record<string, string>;
  price: number;
  availability: "listed" | "in_stock";
  deliveryDays?: { minimum: number; maximum: number };
  fetchedAt: string;
};

export type ChatSessionRecord = {
  id: string;
  channel: "whatsapp";
  userId?: string;
  phoneNumber: string;
  roleContext: ChatRoleContext;
  currentIntent?: string;
  state: string;
  metadata?: unknown;
  startedAt: string;
  lastMessageAt: string;
  conversationIdentity: string;
  platformConversationId: string;
  stateVersion: number;
  stateSchemaVersion: number;
  automationStatus: "active" | "paused";
  latestProcessedEventId?: string;
  latestProcessedOccurredAt?: string;
  latestProcessedSequence?: string;
  latestProcessedReceiptOrder?: number;
};

export type MessageEventRecord = {
  id: string;
  chatSessionId: string;
  provider: string;
  direction: MessageDirection;
  providerMessageId: string;
  messageType: MessageType;
  body?: string;
  mediaUrl?: string;
  parsedIntent?: string;
  aiResponseId?: string;
  rawPayload?: unknown;
  createdAt: string;
};

export type WhatsAppOutboundMessageContent = string | (WhatsAppOutboundMessagePayload & Pick<WhatsAppOutboundMessage, "alongsideEventId">);

export type ConversationReplyMode = "text" | "button" | "list" | "cta_url";

export type ConversationAction = "none" | "payment_mark_paid" | "share_group_deal";

export const TURN_PURPOSES = ["answer", "resume_home", "leave_home", "change_home", "stop_home", "request_home_alert", "request_reminder", "unclear_action", "unproven_payment", "show_saved", "show_reminders"] as const;

export type ConversationPlan = {
  purpose?: typeof TURN_PURPOSES[number];
  /** The `OpenItem.id` the message is about. A hint like the rest of the plan: an id that is not open counts as none. */
  openItem?: string;
  savedRecord?: SavedRecordChoice;
  /** Native only: the person asked to see what Neo keeps for them. A read; nothing changes. */
  showSaved?: "everything" | "reminders";
  /** Native only: what to remember of this decision. Kept with the chat session, never in the replay record. */
  plannerTurn?: { line: string; last?: string };
  /** The message is about the photo they sent a little earlier. Only offered while there is one. */
  aboutPhoto?: boolean;
  /** Set locally when the unknown-intent rule alone supplied the question. */
  defaultedClarification?: true;
  intent: ChatIntent;
  roleContext: ChatRoleContext;
  confidence: number;
  replyMode: ConversationReplyMode;
  action: ConversationAction;
  selectionIndex: number;
  needsClarification: boolean;
  clarificationQuestion: string;
  language: string;
  reason: string;
  intents?: ConversationIntentDecision[];
  extractedEntities?: ConversationEntities;
  proposedStateChanges?: ConversationStateChange[];
  requiredTools?: ConversationToolName[];
  missingInformation?: string[];
  requiresConfirmation?: boolean;
  confirmationProvided?: boolean;
  responsePlan?: string;
  semanticDelta?: SemanticTurnDelta;
  /** Set when the turn is conversation (about Neo, small talk or a polite closing) rather than a task; absent means none. */
  conversationalAct?: ConversationalAct;
  /** The planner could not tell what the person wants. Neo asks, and does nothing else. */
  unclear?: true;
  /** The buyer wants to see what is on Neo in general rather than a named product or category. */
  catalogueOverview?: boolean;
  providerResponseId?: string;
  providerUsage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
};

/** Something this person has open with Neo, read from their own records for the planner. `id` is a local name, never a database id. */
export type OpenItem = {
  id: string;
  kind: "home_search" | "reminder_review" | "item_for_sale" | "saved_request";
  label: string;
  /** What Neo asked or needs next. */
  waitingFor?: string;
};

/** One of the sender's own saved records, as the planner sees it. `id` is a local name for this turn, never a database id. */
export type SavedRecord = { id: string; kind: "home_search" | "reminder" | "item_request" | "listing"; label: string; state?: string };

export const SAVED_RECORD_OPERATIONS = ["show", "continue", "revise", "pause", "resume", "cancel", "complete"] as const;
/** Which saved record the message is about and what the person wants with it. A hint: nothing changes without its own confirmation. */
export type SavedRecordChoice = {
  operation: typeof SAVED_RECORD_OPERATIONS[number];
  /** A `SavedRecord.id` from this turn. */
  id?: string;
  kind?: SavedRecord["kind"];
  /** The person's own word for a reminder, whose text the planner is never given, or a label two records share. */
  words?: string;
  /** The one just discussed. */
  focus?: true;
};

/** What Native's first decision remembers of a chat: its last few choices, and the record “it” can mean. */
export type PlannerTurns = { lines: readonly string[]; last?: string; at: string };

export type ConversationPlannerInput = {
  body?: string;
  messageType: MessageType;
  mediaUrl?: string;
  session?: Pick<ChatSessionRecord, "roleContext" | "currentIntent" | "state" | "metadata">;
  /** What Neo can do in this chat right now, so the planner never steers toward a switched-off ability. */
  capabilities?: readonly string[];
  /** False when Commerce is disabled on the WhatsApp front door. Defaults to true. */
  commerceEnabled?: boolean;
  /** The capabilities this person may use on this turn, decided from records and switches. Left out, no shop is assumed. */
  offered?: readonly TurnCapabilityId[];
  /** Redacted, and sent to the planner only: it is left out of the record kept for replay. */
  openItems?: readonly OpenItem[];
  /** Native only. Redacted, and left out of the record kept for replay. */
  savedRecords?: readonly SavedRecord[];
  /** Native only: its earlier choices in this chat and the record last opened. Left out of the replay record. */
  earlierTurns?: readonly string[];
  lastRecord?: string;
  /** Native only: the first decision, when a second request is still needed for the home details. */
  decided?: ConversationPlan;
  /** Redacted recent turns for Native only, omitted from replay. */
  recent?: ConversationHistory["recent"];
  /** The question Neo just asked because it did not understand, so the answer can be read with it. */
  neoAsked?: string;
};

export type ConversationPlannerCapture = {
  proposedOutput: Record<string, unknown>;
  effectiveOutput: ConversationPlan;
  providerResponseId?: string;
  providerUsage?: ConversationPlan["providerUsage"];
};

export type ConversationPlanner = {
  name: string;
  usesRecentHistory?: boolean;
  usesSavedRecords?: boolean;
  model?: string;
  promptVersion?: string;
  schemaVersion?: string;
  providerRequestsPerPlan?: number;
  plan(input: ConversationPlannerInput): MaybePromise<ConversationPlan>;
  capturePlan?(input: ConversationPlannerInput): MaybePromise<ConversationPlannerCapture>;
  /** Writes a short reply to a pure greeting in the customer's own style. Optional; a deterministic mirrored reply is used without it. */
  greet?: GreetingWriter;
  /** Answers a question about Neo or small talk from the live capability list, or acknowledges a polite closing. Optional; deterministic wording is used without it. */
  converse?: ConversationalReplyWriter;
  /** Checks a model-written reply about Neo or small talk against Neo's facts and live capabilities before it is sent. */
  checkReply?: ConversationalReplyChecker;
  /** Answers a turn with read-only tools. Used only while the assistant-tools switch is on. */
  assist?: AssistantTurnRunner;
};

export type OpenAiConversationPlannerConfig = {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  requestTimeoutMs?: number;
  maximumAttempts?: number;
};

export type CatalogueAiProvider = {
  name: string;
  generateProductDraft(input: {
    body?: string;
    mediaUrl?: string;
    messageType: MessageType;
    merchant: MerchantRecord;
    store: StoreRecord;
  }): CatalogueDraft;
};

export type ConversationToolExecutionSnapshot = ConversationReadPlanResult["results"][number];
