import type { LogisticsProviderName } from "./domain";

export const WHATSAPP_FLOW_CONTRACT_REGISTRY_VERSION = "neo-whatsapp-flow-contracts-v1" as const;
export const DELIVERY_ADDRESS_FLOW_KEY = "delivery_address" as const;
export const DELIVERY_ADDRESS_FLOW_VERSION = "1" as const;
export const DELIVERY_ADDRESS_FLOW_START_SCREEN = "DELIVERY_ADDRESS" as const;
export const DELIVERY_ADDRESS_FLOW_TOKEN_TTL_SECONDS = 30 * 60;
export const PAYMENT_METHOD_FLOW_KEY = "payment_method" as const;
export const PAYMENT_METHOD_FLOW_VERSION = "1" as const;
export const PAYMENT_METHOD_FLOW_START_SCREEN = "PAYMENT_METHOD" as const;
export const PAYMENT_METHOD_FLOW_TOKEN_TTL_SECONDS = 15 * 60;
export const SELLER_IDENTITY_FLOW_KEY = "seller_identity" as const;
export const SELLER_IDENTITY_FLOW_VERSION = "1" as const;
export const SELLER_IDENTITY_FLOW_START_SCREEN = "SELLER_VERIFICATION" as const;
export const SELLER_IDENTITY_FLOW_TOKEN_TTL_SECONDS = 15 * 60;
export const BUYER_CHECKOUT_FLOW_KEY = "buyer_checkout" as const;
export const BUYER_CHECKOUT_FLOW_VERSION = "1" as const;
export const BUYER_CHECKOUT_FLOW_START_SCREEN = "FILTERS" as const;
export const BUYER_CHECKOUT_FLOW_TOKEN_TTL_SECONDS = 30 * 60;
export const BUYER_CHECKOUT_FLOW_SCREENS = ["FILTERS", "OFFERS", "COMPARE", "DETAIL", "SHOP", "PRODUCTS_ENTRY", "PRODUCTS", "CART", "ADDRESS_ENTRY", "ADDRESS", "DELIVERY", "PAYMENT", "REVIEW"] as const;

export type BuyerCheckoutFlowScreen = (typeof BUYER_CHECKOUT_FLOW_SCREENS)[number];
export type WhatsAppFlowKey = typeof DELIVERY_ADDRESS_FLOW_KEY | typeof PAYMENT_METHOD_FLOW_KEY | typeof SELLER_IDENTITY_FLOW_KEY | typeof BUYER_CHECKOUT_FLOW_KEY;
export type WhatsAppFlowSubjectType = "cart" | "group_deal" | "pending_action" | "merchant" | "flow_session";

export type WhatsAppFlowResponseField = {
  required: boolean;
  maximumLength: number;
};

export type WhatsAppFlowContract = {
  registryVersion: typeof WHATSAPP_FLOW_CONTRACT_REGISTRY_VERSION;
  key: WhatsAppFlowKey;
  version: string;
  responseSchemaVersion: string;
  startScreen: string;
  responseFields: Readonly<Record<string, WhatsAppFlowResponseField>>;
  tokenBindings: readonly [
    "tenant_id",
    "domain",
    "flow_key",
    "flow_version",
    "screen",
    "actor_user_id",
    "chat_session_id",
    "subject_type",
    "subject_id",
    "pending_action_id",
    "issued_at",
    "expires_at",
  ];
  tokenTtlSeconds: number;
  webFallback: {
    kind: "buyer_product_checkout" | "plain_chat_payment" | "plain_chat_identity_retry";
    pathTemplate?: string;
  };
  legacyResponseKeys: readonly string[];
};

export type ValidatedDeliveryAddressFlowResponse = {
  flow_type: "address";
  flow_token?: string;
  recipient_name: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  country?: string;
  landmark?: string;
  delivery_instructions?: string;
  delivery_window: "earliest_available" | "morning" | "afternoon" | "evening";
};

export type ValidatedPaymentMethodFlowResponse = {
  flow_type: "payment_method";
  flow_token: string;
  payment_method: "bank_transfer";
};

export type ValidatedSellerIdentityFlowResponse = {
  flow_type: "seller_identity";
  flow_token: string;
  legal_name: string;
  nin: string;
  consent: "yes";
};

export type BuyerCheckoutFlowCartItem = {
  productVariantId: string;
  quantity: number;
};

export type BuyerCheckoutOfferSort = "relevance" | "price_low_to_high" | "rating_high_to_low";
export type BuyerCheckoutDeliveryPreference = "earliest_available" | "lowest_cost";

export type BuyerCheckoutDiscoveryFilters = {
  minimumPriceNaira?: number;
  maximumPriceNaira?: number;
  color?: string;
  size?: string;
  brand?: string;
  location?: string;
  verifiedOnly: boolean;
  sort: BuyerCheckoutOfferSort;
  deliveryPreference: BuyerCheckoutDeliveryPreference;
};

export type BuyerCheckoutFlowState = {
  query: string;
  filters: BuyerCheckoutDiscoveryFilters;
  visibleOfferCount?: number;
  selectedOfferIds?: string[];
  selectedOfferId?: string;
  selectedOfferPrice?: number;
  selectedOfferAvailableForSale?: number;
  selectedStoreId?: string;
  items: BuyerCheckoutFlowCartItem[];
  recoveryItems?: BuyerCheckoutFlowCartItem[];
  checkoutDraftActionId?: string;
  quote?: {
    provider: LogisticsProviderName;
    providerReference: string;
    service: string;
    fee: number;
    currency: "NGN";
    promisedDeliveryWindow: string;
    pickupAddressId: string;
    expiresAt: string;
  };
  addressDigest?: string;
};

export type ValidatedBuyerCheckoutFlowResponse = {
  flow_type: "buyer_checkout";
  flow_token: string;
  flow_session_id: string;
  store_id: string;
  items: BuyerCheckoutFlowCartItem[];
  recipient_name: string;
  line1: string;
  line2?: string;
  city: string;
  state: string;
  country: string;
  landmark?: string;
  delivery_instructions?: string;
  delivery_window: "earliest_available" | "morning" | "afternoon" | "evening";
  payment_method: "bank_transfer";
  quote_provider: LogisticsProviderName;
  quote_provider_reference: string;
  quote_service: string;
  quote_fee: number;
  quote_currency: "NGN";
  quote_delivery_window: string;
  quote_pickup_address_id: string;
  quote_expires_at: string;
};

export type WhatsAppFlowContractErrorCode =
  | "unknown_flow_key"
  | "unsupported_flow_version"
  | "unknown_flow_screen"
  | "unknown_response_field"
  | "missing_response_field"
  | "invalid_response_field";

export class WhatsAppFlowContractError extends Error {
  constructor(readonly code: WhatsAppFlowContractErrorCode, message: string) {
    super(message);
    this.name = "WhatsAppFlowContractError";
  }
}

const DELIVERY_ADDRESS_RESPONSE_FIELDS = {
  recipient_name: { required: true, maximumLength: 120 },
  line1: { required: true, maximumLength: 240 },
  line2: { required: false, maximumLength: 240 },
  city: { required: true, maximumLength: 120 },
  state: { required: true, maximumLength: 120 },
  country: { required: false, maximumLength: 120 },
  landmark: { required: false, maximumLength: 240 },
  delivery_instructions: { required: false, maximumLength: 300 },
  delivery_window: { required: false, maximumLength: 32 },
} as const satisfies Readonly<Record<string, WhatsAppFlowResponseField>>;

export const DELIVERY_ADDRESS_FLOW_CONTRACT: WhatsAppFlowContract = Object.freeze({
  registryVersion: WHATSAPP_FLOW_CONTRACT_REGISTRY_VERSION,
  key: DELIVERY_ADDRESS_FLOW_KEY,
  version: DELIVERY_ADDRESS_FLOW_VERSION,
  responseSchemaVersion: "neo-delivery-address-flow-response-v1",
  startScreen: DELIVERY_ADDRESS_FLOW_START_SCREEN,
  responseFields: DELIVERY_ADDRESS_RESPONSE_FIELDS,
  tokenBindings: [
    "tenant_id",
    "domain",
    "flow_key",
    "flow_version",
    "screen",
    "actor_user_id",
    "chat_session_id",
    "subject_type",
    "subject_id",
    "pending_action_id",
    "issued_at",
    "expires_at",
  ] as const,
  tokenTtlSeconds: DELIVERY_ADDRESS_FLOW_TOKEN_TTL_SECONDS,
  webFallback: {
    kind: "buyer_product_checkout" as const,
    pathTemplate: "/stores/{storeSlug}/products/{productId}/checkout",
  },
  legacyResponseKeys: ["address"] as const,
});

const PAYMENT_METHOD_RESPONSE_FIELDS = {
  payment_method: { required: true, maximumLength: 32 },
} as const satisfies Readonly<Record<string, WhatsAppFlowResponseField>>;

export const PAYMENT_METHOD_FLOW_CONTRACT: WhatsAppFlowContract = Object.freeze({
  registryVersion: WHATSAPP_FLOW_CONTRACT_REGISTRY_VERSION,
  key: PAYMENT_METHOD_FLOW_KEY,
  version: PAYMENT_METHOD_FLOW_VERSION,
  responseSchemaVersion: "neo-payment-method-flow-response-v1",
  startScreen: PAYMENT_METHOD_FLOW_START_SCREEN,
  responseFields: PAYMENT_METHOD_RESPONSE_FIELDS,
  tokenBindings: DELIVERY_ADDRESS_FLOW_CONTRACT.tokenBindings,
  tokenTtlSeconds: PAYMENT_METHOD_FLOW_TOKEN_TTL_SECONDS,
  webFallback: { kind: "plain_chat_payment" as const },
  legacyResponseKeys: [] as const,
});

const SELLER_IDENTITY_RESPONSE_FIELDS = {
  legal_name: { required: true, maximumLength: 160 },
  nin: { required: true, maximumLength: 11 },
  consent: { required: true, maximumLength: 16 },
} as const satisfies Readonly<Record<string, WhatsAppFlowResponseField>>;

const BUYER_CHECKOUT_RESPONSE_FIELDS = {
  flow_session_id: { required: true, maximumLength: 120 },
  store_id: { required: true, maximumLength: 120 },
  items_json: { required: true, maximumLength: 8_000 },
  recipient_name: { required: true, maximumLength: 120 },
  line1: { required: true, maximumLength: 240 },
  line2: { required: false, maximumLength: 240 },
  city: { required: true, maximumLength: 120 },
  state: { required: true, maximumLength: 120 },
  country: { required: true, maximumLength: 120 },
  landmark: { required: false, maximumLength: 240 },
  delivery_instructions: { required: false, maximumLength: 300 },
  delivery_window: { required: true, maximumLength: 32 },
  payment_method: { required: true, maximumLength: 32 },
  quote_provider: { required: true, maximumLength: 80 },
  quote_provider_reference: { required: true, maximumLength: 240 },
  quote_service: { required: true, maximumLength: 160 },
  quote_fee: { required: true, maximumLength: 24 },
  quote_currency: { required: true, maximumLength: 8 },
  quote_delivery_window: { required: true, maximumLength: 160 },
  quote_pickup_address_id: { required: true, maximumLength: 120 },
  quote_expires_at: { required: true, maximumLength: 40 },
} as const satisfies Readonly<Record<string, WhatsAppFlowResponseField>>;

export const SELLER_IDENTITY_FLOW_CONTRACT: WhatsAppFlowContract = Object.freeze({
  registryVersion: WHATSAPP_FLOW_CONTRACT_REGISTRY_VERSION,
  key: SELLER_IDENTITY_FLOW_KEY,
  version: SELLER_IDENTITY_FLOW_VERSION,
  responseSchemaVersion: "neo-seller-identity-flow-response-v1",
  startScreen: SELLER_IDENTITY_FLOW_START_SCREEN,
  responseFields: SELLER_IDENTITY_RESPONSE_FIELDS,
  tokenBindings: DELIVERY_ADDRESS_FLOW_CONTRACT.tokenBindings,
  tokenTtlSeconds: SELLER_IDENTITY_FLOW_TOKEN_TTL_SECONDS,
  webFallback: { kind: "plain_chat_identity_retry" as const },
  legacyResponseKeys: ["verification"] as const,
});

export const BUYER_CHECKOUT_FLOW_CONTRACT: WhatsAppFlowContract = Object.freeze({
  registryVersion: WHATSAPP_FLOW_CONTRACT_REGISTRY_VERSION,
  key: BUYER_CHECKOUT_FLOW_KEY,
  version: BUYER_CHECKOUT_FLOW_VERSION,
  responseSchemaVersion: "neo-buyer-checkout-flow-response-v1",
  startScreen: BUYER_CHECKOUT_FLOW_START_SCREEN,
  responseFields: BUYER_CHECKOUT_RESPONSE_FIELDS,
  tokenBindings: DELIVERY_ADDRESS_FLOW_CONTRACT.tokenBindings,
  tokenTtlSeconds: BUYER_CHECKOUT_FLOW_TOKEN_TTL_SECONDS,
  webFallback: { kind: "buyer_product_checkout" as const },
  legacyResponseKeys: [] as const,
});

const FLOW_CONTRACTS = new Map<string, WhatsAppFlowContract>([
  [contractRegistryKey(DELIVERY_ADDRESS_FLOW_CONTRACT.key, DELIVERY_ADDRESS_FLOW_CONTRACT.version), DELIVERY_ADDRESS_FLOW_CONTRACT],
  [contractRegistryKey(PAYMENT_METHOD_FLOW_CONTRACT.key, PAYMENT_METHOD_FLOW_CONTRACT.version), PAYMENT_METHOD_FLOW_CONTRACT],
  [contractRegistryKey(SELLER_IDENTITY_FLOW_CONTRACT.key, SELLER_IDENTITY_FLOW_CONTRACT.version), SELLER_IDENTITY_FLOW_CONTRACT],
  [contractRegistryKey(BUYER_CHECKOUT_FLOW_CONTRACT.key, BUYER_CHECKOUT_FLOW_CONTRACT.version), BUYER_CHECKOUT_FLOW_CONTRACT],
]);

const RESPONSE_METADATA_FIELDS = new Set([
  "flow_token",
  "flow_type",
  "flow_key",
  "flow_version",
  "flow_contract_version",
  "contract_version",
  "screen",
  "flow_screen",
]);

export function whatsappFlowContract(flowKey: string, version: string): WhatsAppFlowContract {
  const normalizedKey = normalizeWhatsAppFlowKey(flowKey);
  if (!normalizedKey) {
    throw new WhatsAppFlowContractError("unknown_flow_key", `Unknown WhatsApp Flow key: ${flowKey || "[missing]"}.`);
  }
  const contract = FLOW_CONTRACTS.get(contractRegistryKey(normalizedKey, version));
  if (!contract) {
    throw new WhatsAppFlowContractError("unsupported_flow_version", `Unsupported ${normalizedKey} WhatsApp Flow version: ${version || "[missing]"}.`);
  }
  return contract;
}

export function validateDeliveryAddressFlowResponse(
  response: Record<string, string>,
): { contract: WhatsAppFlowContract; response: ValidatedDeliveryAddressFlowResponse; legacy: boolean } {
  const suppliedFlowKey = firstNonBlank(response.flow_key, response.flow_type);
  const suppliedFlowKeys = [response.flow_key, response.flow_type].map((value) => value?.trim()).filter((value): value is string => Boolean(value));
  const normalizedFlowKeys = suppliedFlowKeys.map(normalizeWhatsAppFlowKey);
  const normalizedFlowKey = normalizedFlowKeys[0];
  if (!normalizedFlowKey) {
    throw new WhatsAppFlowContractError("unknown_flow_key", `Unknown WhatsApp Flow key: ${suppliedFlowKey ?? "[missing]"}.`);
  }
  const invalidFlowKey = suppliedFlowKeys.find((_value, index) => normalizedFlowKeys[index] !== normalizedFlowKey);
  if (invalidFlowKey) {
    throw new WhatsAppFlowContractError("unknown_flow_key", `Unknown WhatsApp Flow key: ${invalidFlowKey}.`);
  }

  const suppliedVersion = consistentMetadataValue(
    "Flow version",
    response.flow_version,
    response.flow_contract_version,
    response.contract_version,
  );
  const legacy = DELIVERY_ADDRESS_FLOW_CONTRACT.legacyResponseKeys.includes(suppliedFlowKey ?? "") && !suppliedVersion;
  const contract = whatsappFlowContract(normalizedFlowKey, suppliedVersion ?? DELIVERY_ADDRESS_FLOW_VERSION);
  const suppliedScreen = consistentMetadataValue("Flow screen", response.screen, response.flow_screen);
  if (suppliedScreen && suppliedScreen !== contract.startScreen) {
    throw new WhatsAppFlowContractError("unknown_flow_screen", `Unknown ${contract.key} WhatsApp Flow screen: ${suppliedScreen}.`);
  }

  for (const field of Object.keys(response)) {
    if (!RESPONSE_METADATA_FIELDS.has(field) && !(field in contract.responseFields)) {
      throw new WhatsAppFlowContractError("unknown_response_field", `Unknown ${contract.key} WhatsApp Flow response field: ${field}.`);
    }
  }

  const values: Record<string, string> = {};
  for (const [field, definition] of Object.entries(contract.responseFields)) {
    const value = response[field]?.trim();
    if (!value) {
      if (definition.required) {
        throw new WhatsAppFlowContractError("missing_response_field", `${field} is required for ${contract.key} WhatsApp Flow version ${contract.version}.`);
      }
      continue;
    }
    if (value.length > definition.maximumLength) {
      throw new WhatsAppFlowContractError("invalid_response_field", `${field} exceeds the ${definition.maximumLength}-character limit.`);
    }
    values[field] = value;
  }
  const deliveryWindow = values.delivery_window ?? "earliest_available";
  if (!/^(?:earliest_available|morning|afternoon|evening)$/.test(deliveryWindow)) {
    throw new WhatsAppFlowContractError("invalid_response_field", "delivery_window must be one of the published delivery options.");
  }

  return {
    contract,
    legacy,
    response: {
      flow_type: "address",
      ...(response.flow_token?.trim() ? { flow_token: response.flow_token.trim() } : {}),
      recipient_name: values.recipient_name!,
      line1: values.line1!,
      ...(values.line2 ? { line2: values.line2 } : {}),
      city: values.city!,
      state: values.state!,
      ...(values.country ? { country: values.country } : {}),
      ...(values.landmark ? { landmark: values.landmark } : {}),
      ...(values.delivery_instructions ? { delivery_instructions: values.delivery_instructions } : {}),
      delivery_window: deliveryWindow as ValidatedDeliveryAddressFlowResponse["delivery_window"],
    },
  };
}

export function isDeliveryAddressFlowKey(value: string | undefined): boolean {
  return normalizeWhatsAppFlowKey(value) === DELIVERY_ADDRESS_FLOW_KEY;
}

export function isPaymentMethodFlowKey(value: string | undefined): boolean {
  return normalizeWhatsAppFlowKey(value) === PAYMENT_METHOD_FLOW_KEY;
}

export function isSellerIdentityFlowKey(value: string | undefined): boolean {
  return normalizeWhatsAppFlowKey(value) === SELLER_IDENTITY_FLOW_KEY;
}

export function isBuyerCheckoutFlowKey(value: string | undefined): boolean {
  return normalizeWhatsAppFlowKey(value) === BUYER_CHECKOUT_FLOW_KEY;
}

export function validateBuyerCheckoutFlowResponse(
  response: Record<string, string>,
): { contract: WhatsAppFlowContract; response: ValidatedBuyerCheckoutFlowResponse } {
  const suppliedFlowKeys = [response.flow_key, response.flow_type].map((value) => value?.trim()).filter((value): value is string => Boolean(value));
  const invalidFlowKey = suppliedFlowKeys.find((value) => !isBuyerCheckoutFlowKey(value));
  if (suppliedFlowKeys.length === 0 || invalidFlowKey) {
    throw new WhatsAppFlowContractError("unknown_flow_key", `Unknown WhatsApp Flow key: ${invalidFlowKey ?? "[missing]"}.`);
  }
  const version = consistentMetadataValue("Flow version", response.flow_version, response.flow_contract_version, response.contract_version)
    ?? BUYER_CHECKOUT_FLOW_VERSION;
  const contract = whatsappFlowContract(BUYER_CHECKOUT_FLOW_KEY, version);
  const screen = consistentMetadataValue("Flow screen", response.screen, response.flow_screen);
  if (screen && screen !== "REVIEW") throw new WhatsAppFlowContractError("unknown_flow_screen", `Unknown buyer_checkout completion screen: ${screen}.`);
  for (const field of Object.keys(response)) {
    if (!RESPONSE_METADATA_FIELDS.has(field) && !(field in contract.responseFields)) {
      throw new WhatsAppFlowContractError("unknown_response_field", `Unknown buyer_checkout WhatsApp Flow response field: ${field}.`);
    }
  }
  const values: Record<string, string> = {};
  for (const [field, definition] of Object.entries(contract.responseFields)) {
    const value = response[field]?.trim();
    if (!value) {
      if (definition.required) throw new WhatsAppFlowContractError("missing_response_field", `${field} is required for buyer_checkout WhatsApp Flow.`);
      continue;
    }
    if (value.length > definition.maximumLength) throw new WhatsAppFlowContractError("invalid_response_field", `${field} exceeds the ${definition.maximumLength}-character limit.`);
    values[field] = value;
  }
  const flowToken = response.flow_token?.trim();
  if (!flowToken) throw new WhatsAppFlowContractError("missing_response_field", "flow_token is required for buyer_checkout WhatsApp Flow.");
  let items: BuyerCheckoutFlowCartItem[];
  try {
    const parsed = JSON.parse(values.items_json!) as unknown;
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 10) throw new Error("invalid item count");
    items = parsed.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid item");
      const candidate = item as Record<string, unknown>;
      const productVariantId = typeof candidate.productVariantId === "string" ? candidate.productVariantId.trim() : "";
      const quantity = candidate.quantity;
      if (!productVariantId || !Number.isSafeInteger(quantity) || Number(quantity) <= 0) throw new Error("invalid item values");
      return { productVariantId, quantity: Number(quantity) };
    });
    if (new Set(items.map((item) => item.productVariantId)).size !== items.length) throw new Error("duplicate item");
  } catch {
    throw new WhatsAppFlowContractError("invalid_response_field", "items_json must contain one to ten unique variant quantities.");
  }
  const deliveryWindow = values.delivery_window;
  if (!/^(?:earliest_available|morning|afternoon|evening)$/.test(deliveryWindow ?? "")) throw new WhatsAppFlowContractError("invalid_response_field", "delivery_window is unsupported.");
  if (values.payment_method !== "bank_transfer") throw new WhatsAppFlowContractError("invalid_response_field", "payment_method must be bank_transfer.");
  if (values.quote_currency !== "NGN") throw new WhatsAppFlowContractError("invalid_response_field", "quote_currency must be NGN.");
  const quoteFee = Number(values.quote_fee);
  if (!Number.isSafeInteger(quoteFee) || quoteFee < 0) throw new WhatsAppFlowContractError("invalid_response_field", "quote_fee must be non-negative integer minor units.");
  if (!Number.isFinite(Date.parse(values.quote_expires_at!))) throw new WhatsAppFlowContractError("invalid_response_field", "quote_expires_at must be an ISO timestamp.");
  if (!/^(?:mock|manual|kwik|sendbox)$/.test(values.quote_provider!)) throw new WhatsAppFlowContractError("invalid_response_field", "quote_provider is unsupported.");
  return {
    contract,
    response: {
      flow_type: BUYER_CHECKOUT_FLOW_KEY,
      flow_token: flowToken,
      flow_session_id: values.flow_session_id!,
      store_id: values.store_id!,
      items,
      recipient_name: values.recipient_name!,
      line1: values.line1!,
      ...(values.line2 ? { line2: values.line2 } : {}),
      city: values.city!,
      state: values.state!,
      country: values.country!,
      ...(values.landmark ? { landmark: values.landmark } : {}),
      ...(values.delivery_instructions ? { delivery_instructions: values.delivery_instructions } : {}),
      delivery_window: deliveryWindow as ValidatedBuyerCheckoutFlowResponse["delivery_window"],
      payment_method: "bank_transfer",
      quote_provider: values.quote_provider as LogisticsProviderName,
      quote_provider_reference: values.quote_provider_reference!,
      quote_service: values.quote_service!,
      quote_fee: quoteFee,
      quote_currency: "NGN",
      quote_delivery_window: values.quote_delivery_window!,
      quote_pickup_address_id: values.quote_pickup_address_id!,
      quote_expires_at: values.quote_expires_at!,
    },
  };
}

export function validatePaymentMethodFlowResponse(
  response: Record<string, string>,
): { contract: WhatsAppFlowContract; response: ValidatedPaymentMethodFlowResponse } {
  const suppliedFlowKeys = [response.flow_key, response.flow_type].map((value) => value?.trim()).filter((value): value is string => Boolean(value));
  const invalidFlowKey = suppliedFlowKeys.find((value) => !isPaymentMethodFlowKey(value));
  if (suppliedFlowKeys.length === 0 || invalidFlowKey) {
    throw new WhatsAppFlowContractError("unknown_flow_key", `Unknown WhatsApp Flow key: ${invalidFlowKey ?? "[missing]"}.`);
  }
  const version = consistentMetadataValue("Flow version", response.flow_version, response.flow_contract_version, response.contract_version)
    ?? PAYMENT_METHOD_FLOW_VERSION;
  const contract = whatsappFlowContract(PAYMENT_METHOD_FLOW_KEY, version);
  const screen = consistentMetadataValue("Flow screen", response.screen, response.flow_screen);
  if (screen && screen !== contract.startScreen) {
    throw new WhatsAppFlowContractError("unknown_flow_screen", `Unknown ${contract.key} WhatsApp Flow screen: ${screen}.`);
  }
  for (const field of Object.keys(response)) {
    if (!RESPONSE_METADATA_FIELDS.has(field) && !(field in contract.responseFields)) {
      throw new WhatsAppFlowContractError("unknown_response_field", `Unknown ${contract.key} WhatsApp Flow response field: ${field}.`);
    }
  }
  const flowToken = response.flow_token?.trim();
  if (!flowToken) throw new WhatsAppFlowContractError("missing_response_field", "flow_token is required for payment_method WhatsApp Flow.");
  const paymentMethod = response.payment_method?.trim();
  if (!paymentMethod) throw new WhatsAppFlowContractError("missing_response_field", "payment_method is required for payment_method WhatsApp Flow.");
  if (paymentMethod !== "bank_transfer") {
    throw new WhatsAppFlowContractError("invalid_response_field", `Unsupported payment_method WhatsApp Flow method: ${paymentMethod}.`);
  }
  return { contract, response: { flow_type: "payment_method", flow_token: flowToken, payment_method: paymentMethod } };
}

export function validateSellerIdentityFlowResponse(response: Record<string, string>): ValidatedSellerIdentityFlowResponse {
  const suppliedFlowKeys = [response.flow_key, response.flow_type].map((value) => value?.trim()).filter((value): value is string => Boolean(value));
  const invalidFlowKey = suppliedFlowKeys.find((value) => !isSellerIdentityFlowKey(value));
  if (suppliedFlowKeys.length === 0 || invalidFlowKey) {
    throw new WhatsAppFlowContractError("unknown_flow_key", `Unknown WhatsApp Flow key: ${invalidFlowKey ?? "[missing]"}.`);
  }
  const version = consistentMetadataValue("Flow version", response.flow_version, response.flow_contract_version, response.contract_version)
    ?? SELLER_IDENTITY_FLOW_VERSION;
  const contract = whatsappFlowContract(SELLER_IDENTITY_FLOW_KEY, version);
  const screen = consistentMetadataValue("Flow screen", response.screen, response.flow_screen);
  if (screen && screen !== contract.startScreen) {
    throw new WhatsAppFlowContractError("unknown_flow_screen", `Unknown ${contract.key} WhatsApp Flow screen: ${screen}.`);
  }
  for (const field of Object.keys(response)) {
    if (!RESPONSE_METADATA_FIELDS.has(field) && !(field in contract.responseFields)) {
      throw new WhatsAppFlowContractError("unknown_response_field", `Unknown ${contract.key} WhatsApp Flow response field: ${field}.`);
    }
  }
  const flowToken = response.flow_token?.trim();
  const legalName = response.legal_name?.trim();
  const nin = response.nin?.trim();
  const consent = response.consent?.trim().toLowerCase();
  if (!flowToken) throw new WhatsAppFlowContractError("missing_response_field", "flow_token is required for seller_identity WhatsApp Flow.");
  if (!legalName) throw new WhatsAppFlowContractError("missing_response_field", "legal_name is required for seller_identity WhatsApp Flow.");
  if (legalName.length > SELLER_IDENTITY_RESPONSE_FIELDS.legal_name.maximumLength) throw new WhatsAppFlowContractError("invalid_response_field", "legal_name exceeds the 160-character limit.");
  if (!nin) throw new WhatsAppFlowContractError("missing_response_field", "nin is required for seller_identity WhatsApp Flow.");
  if (!/^\d{11}$/.test(nin)) throw new WhatsAppFlowContractError("invalid_response_field", "nin must be exactly 11 digits.");
  if (consent !== "yes") throw new WhatsAppFlowContractError("invalid_response_field", "Explicit seller identity consent is required.");
  return { flow_type: SELLER_IDENTITY_FLOW_KEY, flow_token: flowToken, legal_name: legalName, nin, consent: "yes" };
}

function normalizeWhatsAppFlowKey(value: string | undefined): WhatsAppFlowKey | undefined {
  const normalized = value?.trim();
  if (normalized === BUYER_CHECKOUT_FLOW_KEY) return BUYER_CHECKOUT_FLOW_KEY;
  if (normalized === PAYMENT_METHOD_FLOW_KEY) return PAYMENT_METHOD_FLOW_KEY;
  if (normalized === SELLER_IDENTITY_FLOW_KEY || SELLER_IDENTITY_FLOW_CONTRACT.legacyResponseKeys.includes(normalized ?? "")) return SELLER_IDENTITY_FLOW_KEY;
  return normalized === DELIVERY_ADDRESS_FLOW_KEY || DELIVERY_ADDRESS_FLOW_CONTRACT.legacyResponseKeys.includes(normalized ?? "")
    ? DELIVERY_ADDRESS_FLOW_KEY
    : undefined;
}

function contractRegistryKey(flowKey: string, version: string): string {
  return `${flowKey}@${version}`;
}

function firstNonBlank(...values: Array<string | undefined>): string | undefined {
  return values.map((value) => value?.trim()).find(Boolean);
}

function consistentMetadataValue(label: string, ...values: Array<string | undefined>): string | undefined {
  const supplied = [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
  if (supplied.length > 1) {
    throw new WhatsAppFlowContractError("invalid_response_field", `${label} metadata conflicts within the WhatsApp Flow response.`);
  }
  return supplied[0];
}
