import { createHash, randomUUID } from "node:crypto";

import { publishedCatalogueVariant, type CatalogueSearchResult } from "../../../platform/neo-api/src/commerce/catalog";
import { buyerCheckoutFlowImage } from "./buyer-checkout-flow-image";
import {
  initialBuyerCheckoutFilters,
  readBuyerCheckoutOffers,
  type BuyerCheckoutOffer,
  type BuyerCheckoutOfferFacets,
} from "../../../platform/neo-api/src/commerce/buyer-checkout-offers";
import { sensitiveCheckoutFields } from "../../../platform/neo-api/src/shared/checkout-address-privacy";
import { getMerchant } from "../../../platform/neo-api/src/commerce/commerce";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { getPendingAction, type PendingDeliveryQuote, type PendingPlaceOrderPayload, type StagedDeliveryAddress } from "../../../platform/neo-api/src/shared/pending-actions";
import { quotePendingOrderDelivery, type LogisticsProvider } from "../../../platform/neo-api/src/shared/shipments";
import {
  BUYER_CHECKOUT_FLOW_CONTRACT,
  BUYER_CHECKOUT_FLOW_KEY,
  BUYER_CHECKOUT_FLOW_SCREENS,
  BUYER_CHECKOUT_FLOW_START_SCREEN,
  type BuyerCheckoutDiscoveryFilters,
  type BuyerCheckoutFlowCartItem,
  type BuyerCheckoutFlowScreen,
  type BuyerCheckoutFlowState,
  type ValidatedBuyerCheckoutFlowResponse,
  validateBuyerCheckoutFlowResponse,
  WhatsAppFlowContractError,
} from "../../../platform/neo-api/src/shared/whatsapp-flow-contracts";
import { digestWhatsAppFlowToken, issueWhatsAppFlowToken, verifyWhatsAppFlowToken } from "../../../platform/neo-api/src/shared/whatsapp-flow-token";
import { whatsappFlowClientErrorNotification, type WhatsAppFlowEndpointRequest } from "../../../platform/neo-api/src/shared/whatsapp-flow-endpoint";

const FLOW_TENANT_ID = "neo";
const FLOW_DOMAIN = "commerce";
const MAX_FLOW_SHOPS = 10;
const MAX_FLOW_PRODUCTS = 5;
const MAX_FLOW_OFFERS = 20;
const INITIAL_FLOW_OFFERS = 5;

type BuyerCheckoutFlowSessionRow = {
  id: string;
  flow_key: string;
  flow_version: string;
  flow_token_digest: string;
  actor_user_id: string;
  chat_session_id: string;
  subject_type: string;
  subject_id: string;
  current_screen: string;
  state_version: number;
  state_redacted_json: string;
  state_digest: string;
  result_digest: string | null;
  status: BuyerCheckoutFlowSessionStatus;
  last_error_code: string | null;
  expires_at: string;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

export type BuyerCheckoutFlowSessionStatus = "open" | "review_ready" | "completed" | "superseded" | "expired" | "failed";

export type BuyerCheckoutFlowSession = {
  id: string;
  flowTokenDigest: string;
  actorUserId: string;
  chatSessionId: string;
  currentScreen: BuyerCheckoutFlowScreen;
  stateVersion: number;
  state: BuyerCheckoutFlowState;
  stateDigest: string;
  resultDigest?: string;
  status: BuyerCheckoutFlowSessionStatus;
  lastErrorCode?: string;
  expiresAt: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type BuyerCheckoutFlowLaunch = {
  session: BuyerCheckoutFlowSession;
  flowToken: string;
  startScreen: BuyerCheckoutFlowScreen;
  matchCount: number;
  sellerCount: number;
};

export type BuyerCheckoutFlowEndpointResponse = {
  screen?: BuyerCheckoutFlowScreen;
  data: Record<string, unknown>;
};

export class BuyerCheckoutFlowError extends Error {
  constructor(readonly code: "not_found" | "expired" | "not_open" | "invalid_screen" | "invalid_data" | "stale_catalogue" | "quote_unavailable" | "sensitive_address" | "tampered", message: string) {
    super(message);
    this.name = "BuyerCheckoutFlowError";
  }
}

export async function createBuyerCheckoutFlowSession(
  db: AppDatabase,
  input: {
    actorUserId: string;
    chatSessionId: string;
    query: string;
    tokenSecret: string;
    initialFilters?: Partial<BuyerCheckoutDiscoveryFilters>;
    recoveryItems?: BuyerCheckoutFlowCartItem[];
    checkoutItems?: BuyerCheckoutFlowCartItem[];
    checkoutDraftActionId?: string;
    now?: string;
  },
): Promise<BuyerCheckoutFlowLaunch> {
  const now = input.now ?? new Date().toISOString();
  const expiresAt = new Date(Date.parse(now) + BUYER_CHECKOUT_FLOW_CONTRACT.tokenTtlSeconds * 1_000).toISOString();
  const id = randomUUID();
  const checkoutItems = input.checkoutItems?.length ? normalizeItems(input.checkoutItems) : [];
  const recoveryItems = input.recoveryItems?.length
    ? normalizeItems(input.recoveryItems)
    : checkoutItems.length
      ? checkoutItems
      : undefined;
  const state: BuyerCheckoutFlowState = {
    query: normalizedText(input.query, 240),
    filters: mergeInitialFilters(input.query, input.initialFilters),
    items: checkoutItems,
    ...(recoveryItems ? { recoveryItems } : {}),
    ...(input.checkoutDraftActionId ? { checkoutDraftActionId: input.checkoutDraftActionId } : {}),
  };
  const offerRead = await currentOffers(db, state);
  if (offerRead.offers.length === 0) throw new BuyerCheckoutFlowError("stale_catalogue", "No current in-stock products are available for this checkout Flow.");
  const storeIds = unique(offerRead.offers.map((offer) => offer.storeId));
  let startScreen: BuyerCheckoutFlowScreen;
  if (checkoutItems.length) {
    if (offerRead.offers.length !== checkoutItems.length) throw new BuyerCheckoutFlowError("stale_catalogue", "At least one cart item is no longer available for checkout.");
    for (const item of checkoutItems) {
      const offer = offerRead.offers.find((candidate) => candidate.id === item.productVariantId);
      if (!offer || offer.availableForSale < item.quantity) {
        throw new BuyerCheckoutFlowError("stale_catalogue", "At least one cart item no longer has the requested quantity available.");
      }
    }
    if (storeIds.length !== 1) throw new BuyerCheckoutFlowError("invalid_data", "A checkout cart must contain products from one shop.");
    state.selectedStoreId = storeIds[0];
    startScreen = "ADDRESS_ENTRY";
  } else if (state.recoveryItems?.length) {
    startScreen = storeIds.length === 1 ? "PRODUCTS_ENTRY" : "SHOP";
    if (storeIds.length === 1) state.selectedStoreId = storeIds[0];
  } else {
    startScreen = BUYER_CHECKOUT_FLOW_START_SCREEN;
  }
  const flowToken = issueWhatsAppFlowToken({
    secret: required(input.tokenSecret, "WhatsApp Flow token secret"),
    claims: {
      tenantId: FLOW_TENANT_ID,
      domain: FLOW_DOMAIN,
      flowKey: BUYER_CHECKOUT_FLOW_KEY,
      flowVersion: BUYER_CHECKOUT_FLOW_CONTRACT.version,
      screen: BUYER_CHECKOUT_FLOW_START_SCREEN,
      actorUserId: input.actorUserId,
      chatSessionId: input.chatSessionId,
      subjectType: "flow_session",
      subjectId: id,
      issuedAt: now,
      expiresAt,
    },
  });
  const stateJson = JSON.stringify(state);
  const stateDigest = digest(stateJson);
  await db.transaction(async (transaction) => {
    await transaction.execute(
      "UPDATE whatsapp_flow_sessions SET status = 'superseded', updated_at = $1 WHERE chat_session_id = $2 AND flow_key = $3 AND status IN ('open', 'review_ready')",
      [now, input.chatSessionId, BUYER_CHECKOUT_FLOW_KEY],
    );
    await transaction.execute(
      `INSERT INTO whatsapp_flow_sessions
        (id, flow_key, flow_version, flow_token_digest, actor_user_id, chat_session_id, subject_type, subject_id,
         current_screen, state_version, state_redacted_json, state_digest, status, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'flow_session', $7, $8, 1, $9, $10, 'open', $11, $12, $13)`,
      [id, BUYER_CHECKOUT_FLOW_KEY, BUYER_CHECKOUT_FLOW_CONTRACT.version, digestWhatsAppFlowToken(flowToken), input.actorUserId,
        input.chatSessionId, id, startScreen, stateJson, stateDigest, expiresAt, now, now],
    );
  });
  return { session: await getBuyerCheckoutFlowSession(db, id), flowToken, startScreen, matchCount: offerRead.offers.length, sellerCount: unique(offerRead.offers.map((offer) => offer.merchantId)).length };
}

export async function processBuyerCheckoutFlowRequest(
  db: AppDatabase,
  input: {
    request: WhatsAppFlowEndpointRequest;
    tokenSecret: string;
    logisticsProvider?: LogisticsProvider;
    imageAllowedHosts?: string[];
    now?: string;
  },
): Promise<BuyerCheckoutFlowEndpointResponse> {
  if (whatsappFlowClientErrorNotification(input.request)) return { data: { acknowledged: true } };
  if (input.request.action === "ping") return { data: { status: "active" } };
  if (input.request.version !== "3.0") throw new BuyerCheckoutFlowError("invalid_data", "Unsupported WhatsApp Flow endpoint version.");
  const flowToken = required(input.request.flow_token, "buyer_checkout flow token");
  let session = await buyerCheckoutFlowSessionByToken(db, flowToken);
  session = await requireCurrentDiscoveryState(db, session, input.now);
  session = await requireOpenSession(db, session, input.now, input.request.action === "BACK");
  verifySessionToken(session, flowToken, input.tokenSecret, input.now);

  if ((input.request.action === "BACK" || input.request.action === "data_exchange")
      && ["DELIVERY", "PAYMENT", "REVIEW"].includes(session.currentScreen) && sensitiveCheckoutFields(input.request.data ?? {}).length) {
    requireCurrentScreen(session, input.request.screen);
    requireBoundAddress(session, stagedAddress(input.request.data ?? {}));
    const next = await updateSession(db, session, { ...session.state, quote: undefined, addressDigest: undefined }, "ADDRESS", "open", undefined, input.now);
    return addressResponse(db, next, "ADDRESS", null, SAFE_ADDRESS);
  }
  if (input.request.action === "INIT") return await initialResponse(db, session, input.imageAllowedHosts);
  if (input.request.action === "BACK") {
    const screen = requireCurrentScreen(session, input.request.screen);
    return await backResponse(db, session, screen, input.request.data ?? {}, input.imageAllowedHosts, input.now);
  }
  if (input.request.action !== "data_exchange") throw new BuyerCheckoutFlowError("invalid_data", "Unsupported buyer checkout Flow action.");

  const requestedScreen = requireCurrentScreen(session, input.request.screen);
  const screen = requestedScreen === "PRODUCTS_ENTRY"
    ? "PRODUCTS"
    : requestedScreen === "ADDRESS_ENTRY"
      ? "ADDRESS"
      : requestedScreen;
  const data = input.request.data ?? {};
  if (screen === "FILTERS") {
    const filters = filtersFromData(data);
    const nextState: BuyerCheckoutFlowState = {
      ...session.state,
      filters,
      selectedOfferIds: undefined,
      selectedOfferId: undefined,
      selectedOfferPrice: undefined,
      selectedOfferAvailableForSale: undefined,
      selectedStoreId: undefined,
      items: [],
      quote: undefined,
      addressDigest: undefined,
    };
    const offerRead = await currentOffers(db, nextState);
    if (offerRead.offers.length === 0) {
      session = await updateSession(db, session, nextState, "FILTERS", "open", undefined, input.now);
      return filtersResponse(nextState, offerRead.facets, "No in-stock offers match those filters. Adjust one or more filters and try again.");
    }
    session = await updateSession(db, session, nextState, "OFFERS", "open", undefined, input.now);
    return offersResponse(offerRead.offers, session);
  }
  if (screen === "OFFERS") {
    const offerIds = unique(stringArray(data.offer_ids));
    if (offerIds.length === 1 && offerIds[0] === "show_more") {
      const offerRead = await currentOffers(db, session.state);
      const visibleOfferCount = Math.min(
        MAX_FLOW_OFFERS,
        Math.max(INITIAL_FLOW_OFFERS, session.state.visibleOfferCount ?? INITIAL_FLOW_OFFERS) + INITIAL_FLOW_OFFERS,
      );
      session = await updateSession(db, session, { ...session.state, visibleOfferCount }, "OFFERS", "open", undefined, input.now);
      return offersResponse(offerRead.offers, session);
    }
    if (offerIds.includes("show_more")) throw new BuyerCheckoutFlowError("invalid_data", "Choose Show more by itself, or choose up to three offers.");
    if (offerIds.length < 1 || offerIds.length > 3) throw new BuyerCheckoutFlowError("invalid_data", "Choose one offer or up to three offers to compare.");
    const offerRead = await currentOffers(db, session.state);
    if (offerIds.some((id) => !offerRead.offers.some((offer) => offer.id === id))) throw new BuyerCheckoutFlowError("stale_catalogue", "At least one selected offer is no longer available.");
    const selectedOffer = offerIds.length === 1 ? offerRead.offers.find((offer) => offer.id === offerIds[0]) : undefined;
    const nextState = {
      ...session.state,
      selectedOfferIds: offerIds,
      selectedOfferId: selectedOffer?.id,
      selectedOfferPrice: selectedOffer?.price,
      selectedOfferAvailableForSale: selectedOffer?.availableForSale,
    };
    if (offerIds.length === 1) {
      session = await updateSession(db, session, nextState, "DETAIL", "open", undefined, input.now);
      return await detailResponse(offerRead.offers.find((offer) => offer.id === offerIds[0])!, session, input.imageAllowedHosts);
    }
    session = await updateSession(db, session, nextState, "COMPARE", "open", undefined, input.now);
    return comparisonResponse(offerRead.offers.filter((offer) => offerIds.includes(offer.id)), session);
  }
  if (screen === "COMPARE") {
    const offerId = requiredString(data.offer_id, "offer_id");
    if (!session.state.selectedOfferIds?.includes(offerId)) throw new BuyerCheckoutFlowError("tampered", "The selected offer was not part of this comparison.");
    const offer = currentOffer((await currentOffers(db, session.state)).offers, offerId);
    session = await updateSession(db, session, {
      ...session.state,
      selectedOfferId: offerId,
      selectedOfferPrice: offer.price,
      selectedOfferAvailableForSale: offer.availableForSale,
    }, "DETAIL", "open", undefined, input.now);
    return await detailResponse(offer, session, input.imageAllowedHosts);
  }
  if (screen === "DETAIL") {
    const offerId = requiredString(data.offer_id, "offer_id");
    if (offerId !== session.state.selectedOfferId) throw new BuyerCheckoutFlowError("tampered", "The selected offer does not match the reviewed detail.");
    const offers = await currentCheckoutResults(db, session.state);
    const offer = currentOffer(offers, offerId);
    if (offer.price !== session.state.selectedOfferPrice || offer.availableForSale !== session.state.selectedOfferAvailableForSale) {
      const formerPrice = session.state.selectedOfferPrice;
      const formerStock = session.state.selectedOfferAvailableForSale;
      const changes = [
        ...(formerPrice === undefined || formerPrice === offer.price ? [] : [`Price changed from ${money(formerPrice)} to ${money(offer.price)}.`]),
        ...(formerStock === undefined || formerStock === offer.availableForSale ? [] : [`Stock changed from ${formerStock} to ${offer.availableForSale}.`]),
      ];
      session = await updateSession(db, session, {
        ...session.state,
        selectedOfferPrice: offer.price,
        selectedOfferAvailableForSale: offer.availableForSale,
      }, "DETAIL", "open", undefined, input.now);
      return await detailResponse(offer, session, input.imageAllowedHosts, `${changes.join(" ")} Review the current offer before selecting it again.`);
    }
    const nextState = { ...session.state, selectedStoreId: offer.storeId, items: [{ productVariantId: offer.id, quantity: 1 }], quote: undefined, addressDigest: undefined };
    session = await updateSession(db, session, nextState, "PRODUCTS", "open", undefined, input.now);
    return productsResponse(offers.filter((result) => result.storeId === offer.storeId), session, true);
  }
  if (screen === "SHOP") {
    const storeId = requiredString(data.shop_id, "shop_id");
    const results = await currentCheckoutResults(db, session.state);
    if (!results.some((result) => result.storeId === storeId)) throw new BuyerCheckoutFlowError("stale_catalogue", "The selected shop no longer has a matching in-stock product.");
    session = await updateSession(db, session, { ...session.state, selectedStoreId: storeId, items: [], quote: undefined, addressDigest: undefined }, "PRODUCTS", "open", undefined, input.now);
    return productsResponse(results.filter((result) => result.storeId === storeId), session, session.state.items.length > 0);
  }
  if (screen === "PRODUCTS") {
    const variantId = requiredString(data.product_variant_id, "product_variant_id");
    if (variantId === "continue_to_cart") {
      if (session.state.items.length === 0) throw new BuyerCheckoutFlowError("invalid_data", "Choose at least one product before continuing.");
      session = await updateSession(db, session, session.state, "CART", "open", undefined, input.now);
      return await cartResponse(db, session);
    }
    const quantity = positiveInteger(data.quantity, "quantity");
    const allowedIds = await checkoutVariantIds(db, session.state);
    const result = await currentVariantForSession(db, session, variantId, allowedIds);
    if (!session.state.selectedStoreId || result.storeId !== session.state.selectedStoreId) throw new BuyerCheckoutFlowError("tampered", "The selected product does not belong to the active shop.");
    if (result.availableForSale < quantity) throw new BuyerCheckoutFlowError("stale_catalogue", `${result.product.title} no longer has that quantity in stock.`);
    const items = normalizeItems([...session.state.items.filter((item) => item.productVariantId !== variantId), { productVariantId: variantId, quantity }]);
    session = await updateSession(db, session, { ...session.state, items, quote: undefined, addressDigest: undefined }, "CART", "open", undefined, input.now);
    return await cartResponse(db, session);
  }
  if (screen === "CART") {
    const action = requiredString(data.cart_action, "cart_action");
    if (action === "add_more") {
      const results = await currentCheckoutResults(db, session.state);
      return await moveSession(db, session, "PRODUCTS", productsResponse(results.filter((result) => result.storeId === session.state.selectedStoreId), session, true), input.now);
    }
    if (action.startsWith("remove:")) {
      const variantId = action.slice("remove:".length);
      const items = session.state.items.filter((item) => item.productVariantId !== variantId);
      session = await updateSession(db, session, { ...session.state, items, quote: undefined, addressDigest: undefined }, items.length ? "CART" : "PRODUCTS", "open", undefined, input.now);
      return items.length ? await cartResponse(db, session) : productsResponse((await currentCheckoutResults(db, session.state)).filter((result) => result.storeId === session.state.selectedStoreId), session, false);
    }
    if (action !== "checkout" || session.state.items.length === 0) throw new BuyerCheckoutFlowError("invalid_data", "Choose at least one product before checkout.");
    session = await updateSession(db, session, session.state, "ADDRESS", "open", undefined, input.now);
    return await addressResponse(db, session);
  }
  if (screen === "ADDRESS") {
    const addressScreen = requestedScreen === "ADDRESS_ENTRY" ? "ADDRESS_ENTRY" : "ADDRESS";
    if (sensitiveCheckoutFields(data).length) return addressResponse(db, session, addressScreen, null, SAFE_ADDRESS);
    const address = stagedAddress(data);
    if (!input.logisticsProvider) {
      return await addressResponse(db, session, addressScreen, address, "Delivery pricing is unavailable right now. Your cart and delivery details are saved. Close checkout and ask Neo for help in chat, or try again shortly.");
    }
    const items = await currentSessionItems(db, session);
    const first = items[0];
    if (!first) throw new BuyerCheckoutFlowError("invalid_data", "The checkout cart is empty.");
    const merchant = await getMerchant(db, first.merchantId);
    if (!merchant.pickupAddressId) {
      return await addressResponse(db, session, addressScreen, address, "Delivery is not ready for this shop because the seller has not confirmed a private courier handoff point. Your cart and delivery details are saved. Close checkout and choose another shop, or try again after the seller updates it.");
    }
    let quote: PendingDeliveryQuote;
    try {
      quote = await quotePendingOrderDelivery(db, {
        provider: input.logisticsProvider,
        actionReference: `buyer-checkout-flow:${session.id}:${session.stateVersion}`,
        pickupAddressId: merchant.pickupAddressId,
        delivery: address,
        productVariantId: first.variant.id,
        quantity: session.state.items[0]!.quantity,
        items: items.map((item) => ({ productVariantId: item.variant.id, quantity: item.quantity })),
        subtotal: items.reduce((total, item) => total + item.variant.price * item.quantity, 0),
        currency: "NGN",
        now: input.now,
      });
    } catch {
      return await addressResponse(db, session, addressScreen, address, "We could not get a courier price for this address right now. Your cart and delivery details are saved. Check the address and try again, or close checkout and ask Neo for help in chat.");
    }
    const addressDigest = digestAddress(address);
    session = await updateSession(db, session, { ...session.state, quote, addressDigest }, "DELIVERY", "open", undefined, input.now);
    return { screen: "DELIVERY", data: { ...completionData(session, address, quote, items), checkout_error: "" } };
  }
  if (screen === "DELIVERY") {
    const address = stagedAddress(data);
    requireBoundAddress(session, address);
    const quote = session.state.quote;
    if (!quote) throw new BuyerCheckoutFlowError("quote_unavailable", "The delivery quote is unavailable. Go back to the delivery address and request a new price.");
    if (Date.parse(quote.expiresAt) <= Date.parse(input.now ?? new Date().toISOString())) {
      return { screen: "DELIVERY", data: { ...completionData(session, address, quote, await currentSessionItems(db, session)), checkout_error: "This courier quote expired. Go back to Delivery address and tap Continue to get a fresh price. Your cart and address are saved." } };
    }
    session = await updateSession(db, session, session.state, "PAYMENT", "open", undefined, input.now);
    return { screen: "PAYMENT", data: completionData(session, address, quote, await currentSessionItems(db, session)) };
  }
  if (screen === "PAYMENT") {
    if (requiredString(data.payment_method, "payment_method") !== "bank_transfer") throw new BuyerCheckoutFlowError("invalid_data", "Only bank transfer is supported.");
    const address = stagedAddress(data);
    requireBoundAddress(session, address);
    const quote = session.state.quote;
    if (!quote || Date.parse(quote.expiresAt) <= Date.parse(input.now ?? new Date().toISOString())) throw new BuyerCheckoutFlowError("quote_unavailable", "The delivery quote expired. Return to the address screen for a new quote.");
    const items = await currentSessionItems(db, session);
    const reviewData = completionData(session, address, quote, items);
    const resultDigest = digestReview(reviewData);
    session = await updateSession(db, session, session.state, "REVIEW", "review_ready", resultDigest, input.now);
    return { screen: "REVIEW", data: { ...reviewData, result_digest: resultDigest, flow_token: flowToken } };
  }
  throw new BuyerCheckoutFlowError("invalid_screen", "The buyer checkout Flow is already at review.");
}

export async function validateBuyerCheckoutFlowCompletion(
  db: AppDatabase,
  input: { response: Record<string, string>; tokenSecret: string; actorUserId: string; chatSessionId: string; now?: string },
): Promise<{ response: ValidatedBuyerCheckoutFlowResponse; session: BuyerCheckoutFlowSession }> {
  const validated = validateBuyerCheckoutFlowResponse(input.response).response;
  let session = await buyerCheckoutFlowSessionByToken(db, validated.flow_token);
  session = await requireCurrentDiscoveryState(db, session, input.now);
  session = await requireOpenSession(db, session, input.now, true);
  verifySessionToken(session, validated.flow_token, input.tokenSecret, input.now);
  if (session.actorUserId !== input.actorUserId || session.chatSessionId !== input.chatSessionId || session.id !== validated.flow_session_id) {
    throw new BuyerCheckoutFlowError("tampered", "Buyer checkout Flow ownership does not match the active conversation.");
  }
  if (session.status !== "review_ready" || session.currentScreen !== "REVIEW" || !session.resultDigest) throw new BuyerCheckoutFlowError("not_open", "Buyer checkout Flow is not ready for completion.");
  if (validated.store_id !== session.state.selectedStoreId) throw new BuyerCheckoutFlowError("tampered", "Buyer checkout Flow shop changed after review.");
  if (JSON.stringify(normalizeItems(validated.items)) !== JSON.stringify(normalizeItems(session.state.items))) throw new BuyerCheckoutFlowError("tampered", "Buyer checkout Flow items changed after review.");
  // Older clients may have reached review before address screening was introduced.
  if (sensitiveCheckoutFields(input.response).length) throw new BuyerCheckoutFlowError("sensitive_address", SAFE_ADDRESS);
  const address = stagedAddress(validated as unknown as Record<string, unknown>);
  requireBoundAddress(session, address);
  const quote = session.state.quote;
  if (!quote || !sameQuote(quote, validated)) throw new BuyerCheckoutFlowError("tampered", "Buyer checkout Flow delivery quote changed after review.");
  const items = await currentSessionItems(db, session);
  const reviewData = completionData(session, address, quote, items);
  if (digestReview(reviewData) !== session.resultDigest) throw new BuyerCheckoutFlowError("tampered", "Buyer checkout Flow review no longer matches the signed session.");
  return { response: validated, session };
}

export async function completeBuyerCheckoutFlowSession(db: AppDatabase, sessionId: string, resultDigest: string, now = new Date().toISOString()): Promise<void> {
  const result = await db.execute(
    "UPDATE whatsapp_flow_sessions SET status = 'completed', completed_at = $1, updated_at = $2 WHERE id = $3 AND status = 'review_ready' AND result_digest = $4",
    [now, now, sessionId, resultDigest],
  );
  if (Number(result.changes) !== 1) throw new BuyerCheckoutFlowError("not_open", "Buyer checkout Flow completion was already consumed or changed.");
}

export async function getBuyerCheckoutFlowSession(db: AppDatabase, id: string): Promise<BuyerCheckoutFlowSession> {
  const row = await db.queryOne<BuyerCheckoutFlowSessionRow>("SELECT * FROM whatsapp_flow_sessions WHERE id = $1", [id]);
  if (!row) throw new BuyerCheckoutFlowError("not_found", "Buyer checkout Flow session was not found.");
  return mapSession(row);
}

async function buyerCheckoutFlowSessionByToken(db: AppDatabase, token: string): Promise<BuyerCheckoutFlowSession> {
  const row = await db.queryOne<BuyerCheckoutFlowSessionRow>("SELECT * FROM whatsapp_flow_sessions WHERE flow_token_digest = $1", [digestWhatsAppFlowToken(token)]);
  if (!row) throw new BuyerCheckoutFlowError("not_found", "Buyer checkout Flow session was not found.");
  return mapSession(row);
}

function verifySessionToken(session: BuyerCheckoutFlowSession, token: string, secret: string, now?: string): void {
  verifyWhatsAppFlowToken({
    token,
    secret: required(secret, "WhatsApp Flow token secret"),
    expected: {
      tenantId: FLOW_TENANT_ID,
      domain: FLOW_DOMAIN,
      flowKey: BUYER_CHECKOUT_FLOW_KEY,
      flowVersion: BUYER_CHECKOUT_FLOW_CONTRACT.version,
      screen: BUYER_CHECKOUT_FLOW_START_SCREEN,
      actorUserId: session.actorUserId,
      chatSessionId: session.chatSessionId,
      subjectType: "flow_session",
      subjectId: session.id,
    },
    now: now ? new Date(now) : undefined,
  });
}

async function requireOpenSession(db: AppDatabase, session: BuyerCheckoutFlowSession, now?: string, allowReview = false): Promise<BuyerCheckoutFlowSession> {
  const currentTime = Date.parse(now ?? new Date().toISOString());
  if (Date.parse(session.expiresAt) <= currentTime) {
    await db.execute("UPDATE whatsapp_flow_sessions SET status = 'expired', updated_at = $1 WHERE id = $2 AND status IN ('open', 'review_ready')", [new Date(currentTime).toISOString(), session.id]);
    throw new BuyerCheckoutFlowError("expired", "Buyer checkout Flow expired. Start the search again.");
  }
  if (session.status !== "open" && !(allowReview && session.status === "review_ready")) throw new BuyerCheckoutFlowError("not_open", "Buyer checkout Flow is no longer active.");
  return session;
}

async function requireCurrentDiscoveryState(db: AppDatabase, session: BuyerCheckoutFlowSession, now?: string): Promise<BuyerCheckoutFlowSession> {
  if (session.state.filters && Array.isArray(session.state.items)) return session;
  const changedAt = now ?? new Date().toISOString();
  await db.execute(
    "UPDATE whatsapp_flow_sessions SET status = 'superseded', last_error_code = 'flow_contract_updated', updated_at = $1 WHERE id = $2 AND status IN ('open', 'review_ready')",
    [changedAt, session.id],
  );
  throw new BuyerCheckoutFlowError("not_open", "Buyer checkout Flow was updated. Start the search again.");
}

async function initialResponse(db: AppDatabase, session: BuyerCheckoutFlowSession, imageAllowedHosts?: string[]): Promise<BuyerCheckoutFlowEndpointResponse> {
  if (session.currentScreen === "ADDRESS_ENTRY") return await addressResponse(db, session, "ADDRESS_ENTRY");
  if (session.currentScreen === "FILTERS" || session.currentScreen === "OFFERS" || session.currentScreen === "DETAIL") {
    const offerRead = await currentOffers(db, session.state);
    if (session.currentScreen === "FILTERS") return filtersResponse(session.state, offerRead.facets);
    if (session.currentScreen === "OFFERS") return offersResponse(offerRead.offers, session);
    return await detailResponse(currentOffer(offerRead.offers, required(session.state.selectedOfferId, "Selected offer id")), session, imageAllowedHosts);
  }
  const results = await currentCheckoutResults(db, session.state);
  const shops = shopOptions(results);
  if (shops.length === 0) throw new BuyerCheckoutFlowError("stale_catalogue", "No matching products remain in stock.");
  if (session.currentScreen === "PRODUCTS_ENTRY") {
    const selectedStoreId = shops[0]!.id;
    const next = session.state.selectedStoreId === selectedStoreId ? session : await updateSession(db, session, { ...session.state, selectedStoreId, items: [] }, "PRODUCTS", "open");
    return productsResponse(results.filter((result) => result.storeId === selectedStoreId), next, next.state.items.length > 0, "PRODUCTS_ENTRY");
  }
  return { screen: "SHOP", data: { query: session.state.query, shop_label: shopLabel(session.state.query), shops, shop_warning: "" } };
}

const SAFE_ADDRESS = "Re-enter your delivery details without passwords, PINs or security codes. For a place name, include the type of place, for example PWD Estate.";

async function addressResponse(
  db: AppDatabase,
  session: BuyerCheckoutFlowSession,
  screen: "ADDRESS" | "ADDRESS_ENTRY" = "ADDRESS",
  staged?: StagedDeliveryAddress | null,
  errorMessage = "",
): Promise<BuyerCheckoutFlowEndpointResponse> {
  await currentSessionItems(db, session);
  const remembered = staged === undefined ? await rememberedCheckoutAddress(db, session) : staged;
  const fields = {
    recipient_name: remembered?.recipientName ?? "",
    line1: remembered?.line1 ?? "",
    line2: remembered?.line2 ?? "",
    city: remembered?.city ?? "",
    state: remembered?.state ?? "",
    country: remembered?.country ?? "Nigeria",
    landmark: remembered?.landmark ?? "",
    delivery_instructions: remembered?.deliveryInstructions ?? "",
    delivery_window: remembered?.preferredDeliveryWindow ?? "earliest_available",
  };
  if (remembered && sensitiveCheckoutFields(fields).length) {
    return addressResponse(db, session, screen, null, SAFE_ADDRESS);
  }
  return {
    screen,
    data: {
      flow_session_id: session.id,
      ...fields,
      checkout_error: errorMessage,
      remembered_checkout_note: staged
        ? "Your delivery details are ready to edit. Continue to request a fresh quote."
        : remembered
        ? "Your last delivery details are ready. Review them and continue, or edit anything that changed."
        : "Add your delivery details once. Neo can prefill them on your next checkout.",
    },
  };
}

async function rememberedCheckoutAddress(db: AppDatabase, session: BuyerCheckoutFlowSession): Promise<StagedDeliveryAddress | undefined> {
  if (session.state.checkoutDraftActionId) {
    const action = await getPendingAction<PendingPlaceOrderPayload>(db, session.state.checkoutDraftActionId);
    if (action.actionType === "place_order"
      && action.actorUserId === session.actorUserId
      && action.chatSessionId === session.chatSessionId) {
      return action.payload.stagedAddress;
    }
  }

  const row = await db.queryOne<{
    recipient_name: string;
    phone_number: string;
    line_1: string;
    line_2: string | null;
    city: string;
    state: string;
    country: string;
    landmark: string | null;
    latitude: number | null;
    longitude: number | null;
    delivery_instructions: string | null;
    preferred_delivery_window: string | null;
  }>(
    `SELECT address.recipient_name, address.phone_number, address.line_1, address.line_2, address.city, address.state,
            address.country, address.landmark, address.latitude, address.longitude, address.delivery_instructions,
            address.preferred_delivery_window
       FROM orders order_record
       INNER JOIN addresses address ON address.id = order_record.delivery_address_id
      WHERE order_record.buyer_id = $1
      ORDER BY order_record.created_at DESC, order_record.id DESC
      LIMIT 1`,
    [session.actorUserId],
  );
  if (!row) return undefined;
  const preferredDeliveryWindow = /^(?:earliest_available|morning|afternoon|evening)$/.test(row.preferred_delivery_window ?? "")
    ? row.preferred_delivery_window as StagedDeliveryAddress["preferredDeliveryWindow"]
    : "earliest_available";
  return {
    recipientName: row.recipient_name,
    phoneNumber: row.phone_number,
    line1: row.line_1,
    ...(row.line_2 ? { line2: row.line_2 } : {}),
    city: row.city,
    state: row.state,
    country: row.country,
    ...(row.landmark ? { landmark: row.landmark } : {}),
    ...(row.latitude === null ? {} : { latitude: Number(row.latitude) }),
    ...(row.longitude === null ? {} : { longitude: Number(row.longitude) }),
    ...(row.delivery_instructions ? { deliveryInstructions: row.delivery_instructions } : {}),
    preferredDeliveryWindow,
  };
}

async function backResponse(
  db: AppDatabase,
  session: BuyerCheckoutFlowSession,
  current: BuyerCheckoutFlowScreen,
  data: Record<string, unknown>,
  imageAllowedHosts?: string[],
  now?: string,
): Promise<BuyerCheckoutFlowEndpointResponse> {
  if (current === "OFFERS") {
    const offerRead = await currentOffers(db, session.state);
    return await moveSession(db, session, "FILTERS", filtersResponse(session.state, offerRead.facets));
  }
  if (current === "COMPARE" || current === "DETAIL") {
    const offerRead = await currentOffers(db, session.state);
    return await moveSession(db, session, "OFFERS", offersResponse(offerRead.offers, session));
  }
  if (current === "PRODUCTS" && session.state.selectedOfferId) {
    const offer = currentOffer((await currentOffers(db, session.state)).offers, session.state.selectedOfferId);
    return await moveSession(db, session, "DETAIL", await detailResponse(offer, session, imageAllowedHosts));
  }
  if (current === "PRODUCTS") return await moveSession(db, session, "SHOP", {
    screen: "SHOP",
    data: {
      query: session.state.query,
      shop_label: shopLabel(session.state.query),
      shops: shopOptions(await currentCheckoutResults(db, session.state)),
      shop_warning: session.state.items.length ? "Changing shops clears the products currently selected in this Flow." : "",
    },
  });
  if (current === "CART") return await moveSession(db, session, "PRODUCTS", productsResponse((await currentCheckoutResults(db, session.state)).filter((result) => result.storeId === session.state.selectedStoreId), session, true));
  if (current === "ADDRESS") return await moveSession(db, session, "CART", await cartResponse(db, session));
  if (current === "DELIVERY") {
    const address = stagedAddress(data);
    requireBoundAddress(session, address);
    const next = await updateSession(db, session, { ...session.state, quote: undefined, addressDigest: undefined }, "ADDRESS", "open", undefined, now);
    return await addressResponse(db, next, "ADDRESS", address);
  }
  if (current === "PAYMENT" || current === "REVIEW") {
    const address = stagedAddress(data);
    requireBoundAddress(session, address);
    const quote = session.state.quote;
    if (!quote) throw new BuyerCheckoutFlowError("quote_unavailable", "The delivery quote is unavailable. Return to the address screen for a new quote.");
    const screen = current === "PAYMENT" ? "DELIVERY" : "PAYMENT";
    const completion = completionData(session, address, quote, await currentSessionItems(db, session));
    return await moveSession(db, session, screen, {
      screen,
      data: screen === "DELIVERY" ? { ...completion, checkout_error: "" } : completion,
    }, now);
  }
  throw new BuyerCheckoutFlowError("invalid_screen", "This checkout step cannot move back through the endpoint.");
}

function productsResponse(results: BuyerCheckoutOffer[], session: BuyerCheckoutFlowSession, canContinue: boolean, screen: "PRODUCTS" | "PRODUCTS_ENTRY" = "PRODUCTS"): BuyerCheckoutFlowEndpointResponse {
  const products = [
    ...(canContinue ? [{ id: "continue_to_cart", title: "Review selected products", description: "Continue to the one-shop cart" }] : []),
    ...results.slice(0, MAX_FLOW_PRODUCTS - (canContinue ? 1 : 0)).map((result) => ({
    id: result.id,
    title: result.productTitle,
    description: `${money(result.price)} · ${result.variantName} · ${result.availableForSale} available`,
    })),
  ];
  if (products.length === 0) throw new BuyerCheckoutFlowError("stale_catalogue", "The selected shop has no matching in-stock products.");
  return { screen, data: { flow_session_id: session.id, shop_id: session.state.selectedStoreId, products } };
}

async function cartResponse(db: AppDatabase, session: BuyerCheckoutFlowSession): Promise<BuyerCheckoutFlowEndpointResponse> {
  const items = await currentSessionItems(db, session);
  const subtotal = items.reduce((total, item) => total + item.variant.price * item.quantity, 0);
  return {
    screen: "CART",
    data: {
      flow_session_id: session.id,
      shop_id: session.state.selectedStoreId,
      cart_items: items.map((item) => ({ id: item.variant.id, title: `${item.quantity} × ${item.product.title}`, description: money(item.variant.price * item.quantity) })),
      cart_summary: items.map((item) => `${item.quantity} × ${item.product.title} · ${money(item.variant.price * item.quantity)}`).join("\n"),
      cart_actions: [
        { id: "add_more", title: "Add another product" },
        { id: "checkout", title: `Continue · ${money(subtotal)}` },
      ],
      subtotal: money(subtotal),
    },
  };
}

function filtersResponse(state: BuyerCheckoutFlowState, facets: BuyerCheckoutOfferFacets, error = ""): BuyerCheckoutFlowEndpointResponse {
  return {
    screen: "FILTERS",
    data: {
      query: state.query,
      heading: `Refine ${state.query}`,
      filter_error: error,
      minimum_price: state.filters.minimumPriceNaira === undefined ? "" : String(state.filters.minimumPriceNaira),
      maximum_price: state.filters.maximumPriceNaira === undefined ? "" : String(state.filters.maximumPriceNaira),
      selected_color: state.filters.color ?? "any",
      selected_size: state.filters.size ?? "any",
      selected_brand: state.filters.brand ?? "any",
      selected_location: state.filters.location ?? "any",
      selected_verified: state.filters.verifiedOnly ? ["verified"] : [],
      selected_sort: state.filters.sort,
      selected_delivery_preference: state.filters.deliveryPreference,
      colors: facetOptions(facets.colors, state.filters.color),
      sizes: facetOptions(facets.sizes, state.filters.size),
      brands: facetOptions(facets.brands, state.filters.brand),
      locations: facetOptions(facets.locations, state.filters.location),
      show_brand_filter: facets.brands.length > 0 || Boolean(state.filters.brand),
      show_color_filter: facets.colors.length > 0 || Boolean(state.filters.color),
      show_size_filter: facets.sizes.length > 0 || Boolean(state.filters.size),
      show_location_filter: facets.locations.length > 0 || Boolean(state.filters.location),
    },
  };
}

function mergeInitialFilters(query: string, explicit: Partial<BuyerCheckoutDiscoveryFilters> | undefined): BuyerCheckoutDiscoveryFilters {
  const parsed = initialBuyerCheckoutFilters(query);
  if (!explicit) return parsed;
  return {
    ...(explicit.minimumPriceNaira === undefined ? parsed.minimumPriceNaira === undefined ? {} : { minimumPriceNaira: parsed.minimumPriceNaira } : { minimumPriceNaira: explicit.minimumPriceNaira }),
    ...(explicit.maximumPriceNaira === undefined ? parsed.maximumPriceNaira === undefined ? {} : { maximumPriceNaira: parsed.maximumPriceNaira } : { maximumPriceNaira: explicit.maximumPriceNaira }),
    ...(explicit.color?.trim() ? { color: explicit.color.trim() } : parsed.color ? { color: parsed.color } : {}),
    ...(explicit.size?.trim() ? { size: explicit.size.trim() } : parsed.size ? { size: parsed.size } : {}),
    ...(explicit.brand?.trim() ? { brand: explicit.brand.trim() } : parsed.brand ? { brand: parsed.brand } : {}),
    ...(explicit.location?.trim() ? { location: explicit.location.trim() } : parsed.location ? { location: parsed.location } : {}),
    verifiedOnly: explicit.verifiedOnly ?? parsed.verifiedOnly,
    sort: explicit.sort ?? parsed.sort,
    deliveryPreference: explicit.deliveryPreference ?? parsed.deliveryPreference,
  };
}

function shopLabel(query: string): string {
  return `Shops matching ${query}`;
}

function offersResponse(offers: BuyerCheckoutOffer[], session: BuyerCheckoutFlowSession): BuyerCheckoutFlowEndpointResponse {
  const visibleOfferCount = Math.min(MAX_FLOW_OFFERS, Math.max(INITIAL_FLOW_OFFERS, session.state.visibleOfferCount ?? INITIAL_FLOW_OFFERS));
  const visible = offers.slice(0, visibleOfferCount);
  if (visible.length === 0) throw new BuyerCheckoutFlowError("stale_catalogue", "No matching products remain in stock.");
  const canShowMore = visible.length < Math.min(offers.length, MAX_FLOW_OFFERS);
  return {
    screen: "OFFERS",
    data: {
      flow_session_id: session.id,
      query: session.state.query,
      result_count: String(offers.length),
      result_note: canShowMore
        ? `Showing the best ${visible.length} of ${offers.length} in-stock offers.`
        : offers.length > MAX_FLOW_OFFERS
          ? `Showing the top ${MAX_FLOW_OFFERS} of ${offers.length} offers. Refine the filters to narrow the list.`
          : `${offers.length} in-stock ${offers.length === 1 ? "offer" : "offers"}`,
      offers: [
        ...visible.map(offerOption),
        ...(canShowMore ? [{ id: "show_more", title: "Show more", description: "Load the next five current offers", metadata: "" }] : []),
      ],
    },
  };
}

function comparisonResponse(offers: BuyerCheckoutOffer[], session: BuyerCheckoutFlowSession): BuyerCheckoutFlowEndpointResponse {
  if (offers.length < 2 || offers.length > 3) throw new BuyerCheckoutFlowError("invalid_data", "Comparison requires two or three current offers.");
  return {
    screen: "COMPARE",
    data: {
      flow_session_id: session.id,
      comparison_summary: offers.map((offer, index) => [
        `${index + 1}. ${offer.productTitle} — ${offer.storeName}`,
        `${money(offer.price)} · ${offer.variantName} · ${offer.availableForSale} available`,
        `${offer.verified ? "Verified by Neo" : "Seller not verified"}${offer.rating === undefined ? "" : ` · ${offer.rating}★ (${offer.reviewCount})`}`,
        `${offer.location ?? "Seller location unavailable"} · Delivery calculated after address · Return help available`,
      ].join("\n")).join("\n\n"),
      compared_offers: offers.map(offerOption),
    },
  };
}

async function detailResponse(offer: BuyerCheckoutOffer, session: BuyerCheckoutFlowSession, imageAllowedHosts?: string[], notice = ""): Promise<BuyerCheckoutFlowEndpointResponse> {
  const variantAttributes = Object.entries(offer.variantAttributes).map(([key, value]) => `${key}: ${value}`).join(" · ");
  return {
    screen: "DETAIL",
    data: {
      flow_session_id: session.id,
      offer_id: offer.id,
      detail_notice: notice || `Here’s the current offer from ${offer.storeName}. Choose a variant before adding it to your cart.`,
      product_image: await buyerCheckoutFlowImage(offer.imageUrl, imageAllowedHosts),
      product_title: offer.productTitle,
      product_description: offer.productDescription ?? "No additional product description was supplied.",
      variant_summary: [offer.variantName, variantAttributes].filter(Boolean).join(" · "),
      seller_name: offer.storeName,
      price_summary: money(offer.price),
      verified_status: offer.verified ? "Verified by Neo" : "Seller not verified",
      rating_summary: offer.rating === undefined ? "No published seller reviews yet" : `${offer.rating} out of 5 from ${offer.reviewCount} published ${offer.reviewCount === 1 ? "review" : "reviews"}`,
      location_summary: offer.location ?? "Seller location unavailable",
      stock_summary: `${offer.availableForSale} available now`,
      seller_facts_summary: [
        offer.verified ? "Verified by Neo" : "Seller not verified",
        offer.rating === undefined ? "No published seller reviews yet" : `${offer.rating} out of 5 from ${offer.reviewCount} published ${offer.reviewCount === 1 ? "review" : "reviews"}`,
        offer.location ?? "Seller location unavailable",
        `${offer.availableForSale} available now`,
      ].join("\n"),
      delivery_status: "Delivery calculated after address",
      return_status: "Return help available",
    },
  };
}

async function currentOffers(db: AppDatabase, state: BuyerCheckoutFlowState) {
  return await readBuyerCheckoutOffers(db, { query: state.query, filters: state.filters, recoveryItems: state.recoveryItems });
}

function currentOffer(offers: BuyerCheckoutOffer[], offerId: string): BuyerCheckoutOffer {
  const offer = offers.find((candidate) => candidate.id === offerId);
  if (!offer) throw new BuyerCheckoutFlowError("stale_catalogue", "The selected offer is no longer published and in stock.");
  return offer;
}

function offerOption(offer: BuyerCheckoutOffer) {
  const trust = offer.verified ? "Verified" : "Not verified";
  const rating = offer.rating === undefined ? "No reviews" : `${offer.rating}★ (${offer.reviewCount})`;
  return {
    id: offer.id,
    title: shortText(offer.productTitle, 30),
    description: shortText(`${offer.storeName} · ${offer.variantName} · ${money(offer.price)} · ${trust} · ${rating} · ${offer.location ?? "Location unavailable"} · ${offer.availableForSale} available · Return help available`, 300),
    metadata: shortText(money(offer.price), 20),
  };
}

function facetOptions(values: string[], selected?: string) {
  const options = unique([...(selected?.trim() ? [selected.trim()] : []), ...values]);
  return [{ id: "any", title: "Any" }, ...options.map((value) => ({ id: value, title: shortText(value, 30) }))].slice(0, 20);
}

function filtersFromData(data: Record<string, unknown>): BuyerCheckoutFlowState["filters"] {
  const minimumPriceNaira = optionalPositiveNaira(data.minimum_price, "minimum_price");
  const maximumPriceNaira = optionalPositiveNaira(data.maximum_price, "maximum_price");
  if (minimumPriceNaira !== undefined && maximumPriceNaira !== undefined && minimumPriceNaira > maximumPriceNaira) {
    throw new BuyerCheckoutFlowError("invalid_data", "Minimum price cannot exceed maximum price.");
  }
  const sort = optionalString(data.sort, 40) ?? "relevance";
  if (!/^(?:relevance|price_low_to_high|rating_high_to_low)$/.test(sort)) throw new BuyerCheckoutFlowError("invalid_data", "The selected offer sort is unsupported.");
  const deliveryPreference = optionalString(data.delivery_preference, 40) ?? "earliest_available";
  if (!/^(?:earliest_available|lowest_cost)$/.test(deliveryPreference)) throw new BuyerCheckoutFlowError("invalid_data", "The selected delivery preference is unsupported.");
  return {
    ...(minimumPriceNaira === undefined ? {} : { minimumPriceNaira }),
    ...(maximumPriceNaira === undefined ? {} : { maximumPriceNaira }),
    ...optionalFacet(data.color, "color"),
    ...optionalFacet(data.size, "size"),
    ...optionalFacet(data.brand, "brand"),
    ...optionalFacet(data.location, "location"),
    verifiedOnly: stringArray(data.verified).includes("verified"),
    sort: sort as BuyerCheckoutFlowState["filters"]["sort"],
    deliveryPreference: deliveryPreference as BuyerCheckoutFlowState["filters"]["deliveryPreference"],
  };
}

function optionalFacet(value: unknown, name: "color" | "size" | "brand" | "location") {
  const selected = optionalString(value, 120);
  return !selected || selected === "any" ? {} : { [name]: selected };
}

function shopOptions(results: BuyerCheckoutOffer[]) {
  const groups = new Map<string, BuyerCheckoutOffer[]>();
  for (const result of results) groups.set(result.storeId, [...(groups.get(result.storeId) ?? []), result]);
  return [...groups.entries()].slice(0, MAX_FLOW_SHOPS).map(([storeId, matches]) => {
    const first = matches[0]!;
    const startingPrice = Math.min(...matches.map((match) => match.price));
    const verified = first.verified ? "Verified · " : "";
    return { id: storeId, title: first.storeName, description: `${verified}${first.location ?? "Location unavailable"} · ${matches.length} matching ${matches.length === 1 ? "item" : "items"} · from ${money(startingPrice)}` };
  });
}

async function currentCheckoutResults(db: AppDatabase, state: BuyerCheckoutFlowState) {
  // Recovery lists follow the supplied cart order, independent of discovery sorting.
  const filters = state.recoveryItems?.length ? { ...state.filters, sort: "relevance" as const } : state.filters;
  return (await currentOffers(db, { ...state, filters })).offers;
}

async function checkoutVariantIds(db: AppDatabase, state: BuyerCheckoutFlowState) {
  return new Set(state.recoveryItems?.length
    ? state.recoveryItems.map((item) => item.productVariantId)
    : (await currentOffers(db, state)).offers.map((offer) => offer.id));
}

async function currentVariantForSession(db: AppDatabase, session: BuyerCheckoutFlowSession, variantId: string, allowedIds: Set<string>): Promise<CatalogueSearchResult> {
  // Ranking determines eligibility. Re-read selected variants for current price, stock and provider freshness.
  const result = allowedIds.has(variantId) ? await publishedCatalogueVariant(db, variantId) : undefined;
  if (!result) throw new BuyerCheckoutFlowError("stale_catalogue", "The selected product is no longer available in this checkout.");
  if (session.state.selectedStoreId && result.storeId !== session.state.selectedStoreId) throw new BuyerCheckoutFlowError("tampered", "The selected product does not belong to the active shop.");
  return result;
}

async function currentSessionItems(db: AppDatabase, session: BuyerCheckoutFlowSession) {
  const items = [];
  const ids = await checkoutVariantIds(db, session.state);
  for (const selected of session.state.items) {
    const result = await currentVariantForSession(db, session, selected.productVariantId, ids);
    if (result.storeId !== session.state.selectedStoreId) throw new BuyerCheckoutFlowError("tampered", "Every checkout item must belong to one shop.");
    if (result.availableForSale < selected.quantity) throw new BuyerCheckoutFlowError("stale_catalogue", `${result.product.title} no longer has the requested quantity in stock.`);
    items.push({ ...result, quantity: selected.quantity });
  }
  return items;
}

async function updateSession(
  db: AppDatabase,
  session: BuyerCheckoutFlowSession,
  state: BuyerCheckoutFlowState,
  screen: BuyerCheckoutFlowScreen,
  status: BuyerCheckoutFlowSessionStatus,
  resultDigest?: string,
  now = new Date().toISOString(),
): Promise<BuyerCheckoutFlowSession> {
  const stateJson = JSON.stringify(state);
  const result = await db.execute(
    `UPDATE whatsapp_flow_sessions
     SET current_screen = $1, state_version = state_version + 1, state_redacted_json = $2, state_digest = $3,
       status = $4, result_digest = $5, last_error_code = NULL, updated_at = $6
     WHERE id = $7 AND state_version = $8 AND status IN ('open', 'review_ready')`,
    [screen, stateJson, digest(stateJson), status, resultDigest ?? null, now, session.id, session.stateVersion],
  );
  if (Number(result.changes) !== 1) throw new BuyerCheckoutFlowError("not_open", "Buyer checkout Flow state changed; reopen the current step.");
  return await getBuyerCheckoutFlowSession(db, session.id);
}

async function moveSession(db: AppDatabase, session: BuyerCheckoutFlowSession, screen: BuyerCheckoutFlowScreen, response: BuyerCheckoutFlowEndpointResponse, now?: string) {
  await updateSession(db, session, session.state, screen, "open", undefined, now);
  return { ...response, screen };
}

function completionData(session: BuyerCheckoutFlowSession, address: StagedDeliveryAddress, quote: PendingDeliveryQuote, items: Awaited<ReturnType<typeof currentSessionItems>>) {
  const itemValues = items.map((item) => ({ productVariantId: item.variant.id, quantity: item.quantity }));
  const subtotal = items.reduce((total, item) => total + item.variant.price * item.quantity, 0);
  return {
    flow_type: BUYER_CHECKOUT_FLOW_KEY,
    flow_key: BUYER_CHECKOUT_FLOW_KEY,
    flow_version: BUYER_CHECKOUT_FLOW_CONTRACT.version,
    screen: "REVIEW",
    flow_session_id: session.id,
    store_id: session.state.selectedStoreId,
    items_json: JSON.stringify(itemValues),
    recipient_name: address.recipientName,
    line1: address.line1,
    line2: address.line2 ?? "",
    city: address.city,
    state: address.state,
    country: address.country,
    landmark: address.landmark ?? "",
    delivery_instructions: address.deliveryInstructions ?? "",
    delivery_window: address.preferredDeliveryWindow ?? "earliest_available",
    payment_method: "bank_transfer",
    quote_provider: quote.provider,
    quote_provider_reference: quote.providerReference,
    quote_service: quote.service,
    quote_fee: String(quote.fee),
    quote_currency: quote.currency,
    quote_delivery_window: quote.promisedDeliveryWindow,
    quote_pickup_address_id: quote.pickupAddressId,
    quote_expires_at: quote.expiresAt,
    shop_summary: items[0]?.storeName ?? "Selected shop",
    cart_summary: items.map((item) => `${item.quantity} × ${item.product.title}`).join("\n"),
    subtotal_summary: money(subtotal),
    delivery_summary: money(quote.fee),
    delivery_service_summary: `${quote.service} · ${quote.promisedDeliveryWindow}`,
    total_summary: money(subtotal + quote.fee),
    payment_summary: "Bank transfer",
    total_breakdown_summary: `Items ${money(subtotal)}\nDelivery ${money(quote.fee)}\nTotal ${money(subtotal + quote.fee)}`,
    address_summary: `${address.line1}, ${address.city}, ${address.state}`,
    address_delivery_summary: `Deliver to ${address.line1}, ${address.city}, ${address.state}`,
    quote_expiry_summary: formatFlowExpiry(quote.expiresAt),
    quote_notice_summary: `This quote expires at ${formatFlowExpiry(quote.expiresAt)}. No rider is booked by continuing.`,
  };
}

function formatFlowExpiry(value: string): string {
  return new Intl.DateTimeFormat("en-NG", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Africa/Lagos" }).format(new Date(value));
}

function stagedAddress(data: Record<string, unknown>): StagedDeliveryAddress {
  const deliveryWindow = optionalString(data.delivery_window) ?? "earliest_available";
  if (!/^(?:earliest_available|morning|afternoon|evening)$/.test(deliveryWindow)) throw new BuyerCheckoutFlowError("invalid_data", "The selected delivery window is unsupported.");
  return {
    recipientName: requiredString(data.recipient_name, "recipient_name", 120),
    phoneNumber: "[BOUND WHATSAPP PHONE]",
    line1: requiredString(data.line1, "line1", 240),
    ...(optionalString(data.line2, 240) ? { line2: optionalString(data.line2, 240) } : {}),
    city: requiredString(data.city, "city", 120),
    state: requiredString(data.state, "state", 120),
    country: optionalString(data.country, 120) ?? "Nigeria",
    ...(optionalString(data.landmark, 240) ? { landmark: optionalString(data.landmark, 240) } : {}),
    ...(optionalString(data.delivery_instructions, 300) ? { deliveryInstructions: optionalString(data.delivery_instructions, 300) } : {}),
    preferredDeliveryWindow: deliveryWindow as StagedDeliveryAddress["preferredDeliveryWindow"],
  };
}

function requireBoundAddress(session: BuyerCheckoutFlowSession, address: StagedDeliveryAddress): void {
  if (!session.state.addressDigest || session.state.addressDigest !== digestAddress(address)) throw new BuyerCheckoutFlowError("tampered", "The delivery address changed after the courier quote.");
}

function digestAddress(address: StagedDeliveryAddress): string {
  const { phoneNumber: _phoneNumber, ...safeAddress } = address;
  return digest(JSON.stringify(safeAddress));
}

function digestReview(data: Record<string, unknown>): string {
  const allowed = Object.fromEntries(Object.entries(data).filter(([key]) => !key.endsWith("_summary") && key !== "flow_type" && key !== "flow_key" && key !== "flow_version" && key !== "screen"));
  return digest(JSON.stringify(allowed));
}

function sameQuote(quote: PendingDeliveryQuote, response: ValidatedBuyerCheckoutFlowResponse): boolean {
  return quote.provider === response.quote_provider
    && quote.providerReference === response.quote_provider_reference
    && quote.service === response.quote_service
    && quote.fee === response.quote_fee
    && quote.currency === response.quote_currency
    && quote.promisedDeliveryWindow === response.quote_delivery_window
    && quote.pickupAddressId === response.quote_pickup_address_id
    && quote.expiresAt === response.quote_expires_at;
}

function requireScreen(value: string | undefined): BuyerCheckoutFlowScreen {
  if (!value || !BUYER_CHECKOUT_FLOW_SCREENS.includes(value as BuyerCheckoutFlowScreen)) throw new BuyerCheckoutFlowError("invalid_screen", "Buyer checkout Flow screen is unsupported.");
  return value as BuyerCheckoutFlowScreen;
}

function requireCurrentScreen(session: BuyerCheckoutFlowSession, value: string | undefined): BuyerCheckoutFlowScreen {
  const screen = requireScreen(value);
  if (screen !== session.currentScreen) throw new BuyerCheckoutFlowError("tampered", "Buyer checkout Flow step does not match the active session.");
  return screen;
}

function normalizeItems(items: BuyerCheckoutFlowCartItem[]): BuyerCheckoutFlowCartItem[] {
  if (items.length < 1 || items.length > MAX_FLOW_PRODUCTS) throw new BuyerCheckoutFlowError("invalid_data", "Buyer checkout Flow requires one to ten products.");
  const normalized = new Map<string, number>();
  for (const item of items) normalized.set(required(item.productVariantId, "Product variant id"), positiveInteger(item.quantity, "Product quantity"));
  return [...normalized.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([productVariantId, quantity]) => ({ productVariantId, quantity }));
}

function mapSession(row: BuyerCheckoutFlowSessionRow): BuyerCheckoutFlowSession {
  if (row.flow_key !== BUYER_CHECKOUT_FLOW_KEY || row.flow_version !== BUYER_CHECKOUT_FLOW_CONTRACT.version) throw new BuyerCheckoutFlowError("tampered", "Buyer checkout Flow contract binding is invalid.");
  const state = JSON.parse(row.state_redacted_json) as BuyerCheckoutFlowState;
  if (digest(row.state_redacted_json) !== row.state_digest) throw new BuyerCheckoutFlowError("tampered", "Buyer checkout Flow state digest is invalid.");
  return {
    id: row.id,
    flowTokenDigest: row.flow_token_digest,
    actorUserId: row.actor_user_id,
    chatSessionId: row.chat_session_id,
    currentScreen: requireScreen(row.current_screen),
    stateVersion: Number(row.state_version),
    state,
    stateDigest: row.state_digest,
    ...(row.result_digest ? { resultDigest: row.result_digest } : {}),
    status: row.status,
    ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
    expiresAt: row.expires_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function money(minorUnits: number): string {
  return new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(minorUnits / 100);
}

function normalizedText(value: string, maximumLength: number): string {
  const normalized = required(value, "Buyer checkout query").replace(/\s+/g, " ");
  if (normalized.length > maximumLength) throw new BuyerCheckoutFlowError("invalid_data", "Buyer checkout query is too long.");
  return normalized;
}

function positiveInteger(value: unknown, label: string): number {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || Number(number) <= 0) throw new BuyerCheckoutFlowError("invalid_data", `${label} must be a positive integer.`);
  return Number(number);
}

function requiredString(value: unknown, label: string, maximumLength = 160): string {
  const normalized = optionalString(value, maximumLength);
  if (!normalized) throw new BuyerCheckoutFlowError("invalid_data", `${label} is required.`);
  return normalized;
}

function optionalString(value: unknown, maximumLength = 160): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new BuyerCheckoutFlowError("invalid_data", "Buyer checkout Flow field must be text.");
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (normalized.length > maximumLength) throw new BuyerCheckoutFlowError("invalid_data", "Buyer checkout Flow field is too long.");
  return normalized;
}

function stringArray(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) throw new BuyerCheckoutFlowError("invalid_data", "Buyer checkout Flow selection must be a text array.");
  return value.map((entry) => entry.trim()).filter(Boolean);
}

function optionalPositiveNaira(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const normalized = typeof value === "string" ? value.replaceAll(",", "").trim() : value;
  const number = typeof normalized === "string" && /^\d+$/.test(normalized) ? Number(normalized) : normalized;
  if (!Number.isSafeInteger(number) || Number(number) <= 0 || Number(number) > 10_000_000_000) throw new BuyerCheckoutFlowError("invalid_data", `${label} must be a positive naira amount.`);
  return Number(number);
}

function shortText(value: string, maximumLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maximumLength ? normalized : `${normalized.slice(0, Math.max(1, maximumLength - 1)).trimEnd()}…`;
}

function required(value: string | undefined, label: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new BuyerCheckoutFlowError("invalid_data", `${label} is required.`);
  return normalized;
}

export function isBuyerCheckoutFlowContractError(error: unknown): error is BuyerCheckoutFlowError | WhatsAppFlowContractError {
  return error instanceof BuyerCheckoutFlowError || error instanceof WhatsAppFlowContractError;
}
