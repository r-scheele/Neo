import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  BUYER_CHECKOUT_FLOW_CONTRACT,
  BUYER_CHECKOUT_FLOW_KEY,
  BUYER_CHECKOUT_FLOW_SCREENS,
  BUYER_CHECKOUT_FLOW_VERSION,
  DELIVERY_ADDRESS_FLOW_CONTRACT,
  DELIVERY_ADDRESS_FLOW_KEY,
  DELIVERY_ADDRESS_FLOW_START_SCREEN,
  DELIVERY_ADDRESS_FLOW_VERSION,
  PAYMENT_METHOD_FLOW_CONTRACT,
  PAYMENT_METHOD_FLOW_KEY,
  PAYMENT_METHOD_FLOW_START_SCREEN,
  PAYMENT_METHOD_FLOW_VERSION,
  SELLER_IDENTITY_FLOW_CONTRACT,
  SELLER_IDENTITY_FLOW_KEY,
  SELLER_IDENTITY_FLOW_START_SCREEN,
  SELLER_IDENTITY_FLOW_VERSION,
  validateDeliveryAddressFlowResponse,
  validateBuyerCheckoutFlowResponse,
  validatePaymentMethodFlowResponse,
  validateSellerIdentityFlowResponse,
  whatsappFlowContract,
  WhatsAppFlowContractError,
} from "../src/shared/whatsapp-flow-contracts";
import { buyerCheckoutFlowImage } from "../../../whatsapp/neo-commerce/src/buyer-checkout-flow-image";

const address = {
  flow_type: "delivery_address",
  flow_version: DELIVERY_ADDRESS_FLOW_VERSION,
  screen: DELIVERY_ADDRESS_FLOW_START_SCREEN,
  flow_token: "signed-token",
  recipient_name: "Ada Buyer",
  line1: "1 Buyer Street",
  city: "Lekki",
  state: "Lagos",
};

test("delivery-address Flow is registered with an immutable version, schema, token bindings, expiry, and web fallback", () => {
  const contract = whatsappFlowContract(DELIVERY_ADDRESS_FLOW_KEY, DELIVERY_ADDRESS_FLOW_VERSION);

  assert.equal(contract, DELIVERY_ADDRESS_FLOW_CONTRACT);
  assert.equal(contract.startScreen, DELIVERY_ADDRESS_FLOW_START_SCREEN);
  assert.equal(contract.responseSchemaVersion, "neo-delivery-address-flow-response-v1");
  assert.equal(contract.tokenTtlSeconds, 1_800);
  assert.deepEqual(contract.tokenBindings, [
    "tenant_id", "domain", "flow_key", "flow_version", "screen", "actor_user_id", "chat_session_id", "subject_type", "subject_id",
    "pending_action_id", "issued_at", "expires_at",
  ]);
  assert.deepEqual(contract.webFallback, {
    kind: "buyer_product_checkout",
    pathTemplate: "/stores/{storeSlug}/products/{productId}/checkout",
  });
});

test("payment-method Flow accepts only signed Paystack transfer approval", () => {
  const contract = whatsappFlowContract(PAYMENT_METHOD_FLOW_KEY, PAYMENT_METHOD_FLOW_VERSION);
  assert.equal(contract, PAYMENT_METHOD_FLOW_CONTRACT);
  assert.equal(contract.startScreen, PAYMENT_METHOD_FLOW_START_SCREEN);
  assert.equal(contract.tokenTtlSeconds, 900);
  assert.deepEqual(contract.webFallback, { kind: "plain_chat_payment" });
  assert.deepEqual(validatePaymentMethodFlowResponse({
    flow_key: PAYMENT_METHOD_FLOW_KEY,
    flow_version: PAYMENT_METHOD_FLOW_VERSION,
    screen: PAYMENT_METHOD_FLOW_START_SCREEN,
    flow_token: "signed-payment-token",
    payment_method: "bank_transfer",
  }).response, {
    flow_type: "payment_method",
    flow_token: "signed-payment-token",
    payment_method: "bank_transfer",
  });
  for (const response of [
    { flow_type: PAYMENT_METHOD_FLOW_KEY, payment_method: "bank_transfer" },
    { flow_key: PAYMENT_METHOD_FLOW_KEY, flow_type: "address", flow_token: "signed", payment_method: "bank_transfer" },
    { flow_type: PAYMENT_METHOD_FLOW_KEY, flow_token: "signed", payment_method: "card" },
    { flow_type: PAYMENT_METHOD_FLOW_KEY, flow_token: "signed", payment_method: "bank_transfer", account_number: "123" },
  ] as Array<Record<string, string>>) {
    assert.throws(() => validatePaymentMethodFlowResponse(response), WhatsAppFlowContractError);
  }
});

test("payment-method Meta asset matches the immutable runtime contract", () => {
  const asset = JSON.parse(readFileSync(new URL("../assets/whatsapp-flows/payment-method.json", import.meta.url), "utf8")) as {
    screens: Array<{ id: string; layout: { children: Array<Record<string, unknown>> } }>;
  };
  const screen = asset.screens[0];
  assert.equal(screen?.id, PAYMENT_METHOD_FLOW_START_SCREEN);
  const selector = screen?.layout.children.find((child) => child.type === "RadioButtonsGroup");
  assert.equal(selector?.name, "payment_method");
  assert.deepEqual(selector?.["data-source"], [{ id: "bank_transfer", title: "Pay with bank transfer" }]);
  const footer = screen?.layout.children.find((child) => child.type === "Footer") as { "on-click-action"?: { payload?: Record<string, string> } } | undefined;
  assert.deepEqual(footer?.["on-click-action"]?.payload, {
    flow_type: PAYMENT_METHOD_FLOW_KEY,
    flow_key: PAYMENT_METHOD_FLOW_KEY,
    flow_version: PAYMENT_METHOD_FLOW_VERSION,
    screen: PAYMENT_METHOD_FLOW_START_SCREEN,
    payment_method: "${form.payment_method}",
  });
});

test("buyer-checkout Meta asset matches the signed dynamic runtime contract", () => {
  const assetText = readFileSync(new URL("../assets/whatsapp-flows/buyer-checkout.json", import.meta.url), "utf8");
  const asset = JSON.parse(assetText) as {
    version: string;
    data_api_version: string;
    routing_model: Record<string, string[]>;
    screens: Array<{ id: string; title?: string; terminal?: boolean; data?: Record<string, unknown>; layout: { children: Array<Record<string, unknown>> } }>;
  };
  assert.equal(BUYER_CHECKOUT_FLOW_CONTRACT.version, BUYER_CHECKOUT_FLOW_VERSION);
  assert.equal(BUYER_CHECKOUT_FLOW_CONTRACT.startScreen, "FILTERS");
  assert.equal(BUYER_CHECKOUT_FLOW_CONTRACT.tokenTtlSeconds, 1_800);
  assert.equal(asset.version, "7.2");
  assert.equal(asset.data_api_version, "3.0");
  assert.deepEqual(asset.screens.map((screen) => screen.id), [...BUYER_CHECKOUT_FLOW_SCREENS]);
  assert.deepEqual(BUYER_CHECKOUT_FLOW_SCREENS, ["FILTERS", "OFFERS", "COMPARE", "DETAIL", "SHOP", "PRODUCTS_ENTRY", "PRODUCTS", "CART", "ADDRESS_ENTRY", "ADDRESS", "DELIVERY", "PAYMENT", "REVIEW"]);
  assert.deepEqual(Object.keys(asset.routing_model), [...BUYER_CHECKOUT_FLOW_SCREENS]);
  const screenIndex = new Map(asset.screens.map((screen, index) => [screen.id, index]));
  const incomingScreens = new Set(Object.values(asset.routing_model).flat());
  for (const entryScreen of ["FILTERS", "SHOP", "PRODUCTS_ENTRY", "ADDRESS_ENTRY"]) {
    assert.equal(incomingScreens.has(entryScreen), false, `${entryScreen} must remain a valid Meta entry screen`);
  }
  for (const [source, targets] of Object.entries(asset.routing_model)) {
    for (const target of targets) {
      assert.ok(screenIndex.get(target)! > screenIndex.get(source)!, `${source}->${target} must be a forward-only Meta Flow route`);
    }
  }
  const productsEntry = asset.screens.find((screen) => screen.id === "PRODUCTS_ENTRY");
  const products = asset.screens.find((screen) => screen.id === "PRODUCTS");
  assert.deepEqual({ title: productsEntry?.title, data: productsEntry?.data, layout: productsEntry?.layout }, { title: products?.title, data: products?.data, layout: products?.layout });
  const addressEntry = asset.screens.find((screen) => screen.id === "ADDRESS_ENTRY");
  const address = asset.screens.find((screen) => screen.id === "ADDRESS");
  assert.deepEqual({ title: addressEntry?.title, data: addressEntry?.data, layout: addressEntry?.layout }, { title: address?.title, data: address?.data, layout: address?.layout });
  assert.equal(asset.screens.at(-1)?.terminal, true);
  const reviewFooter = asset.screens.at(-1)?.layout.children.find((child) => child.type === "Footer") as { "on-click-action"?: { name?: string; payload?: Record<string, unknown> } } | undefined;
  assert.equal(reviewFooter?.["on-click-action"]?.name, "complete");
  assert.equal(reviewFooter?.["on-click-action"]?.payload?.flow_type, BUYER_CHECKOUT_FLOW_KEY);
  assert.equal(reviewFooter?.["on-click-action"]?.payload?.payment_method, "bank_transfer");
  const offers = asset.screens.find((screen) => screen.id === "OFFERS");
  const offerSelector = offers?.layout.children.find((child) => child.type === "CheckboxGroup");
  assert.equal(offerSelector?.name, "offer_ids");
  assert.equal(offerSelector?.["max-selected-items"], 3);
  const detail = asset.screens.find((screen) => screen.id === "DETAIL");
  assert.equal(detail?.layout.children.some((child) => child.type === "Image"), true);
  assert.equal((detail?.layout.children.find((child) => child.type === "Footer") as { label?: string } | undefined)?.label, "Select this offer");
  const payment = asset.screens.find((screen) => screen.id === "PAYMENT");
  assert.equal(payment?.layout.children.some((child) => child.type === "RadioButtonsGroup"), false);
  assert.equal((payment?.layout.children.find((child) => child.type === "Footer") as { label?: string } | undefined)?.label, "Continue");
  for (const [screenId, step] of [["ADDRESS", 1], ["DELIVERY", 2], ["PAYMENT", 3], ["REVIEW", 4]] as const) {
    const checkoutScreen = asset.screens.find((screen) => screen.id === screenId);
    assert.equal(checkoutScreen?.layout.children.some((child) => child.text === `Checkout · Step ${step} of 4`), true);
  }
  assert.equal((address?.layout.children.find((child) => child.type === "Footer") as { label?: string } | undefined)?.label, "Continue");
  const delivery = asset.screens.find((screen) => screen.id === "DELIVERY");
  assert.equal((delivery?.layout.children.find((child) => child.type === "Footer") as { label?: string } | undefined)?.label, "Continue");
  assert.equal(address?.layout.children.find((child) => child.name === "recipient_name")?.["init-value"], "${data.recipient_name}");
  assert.equal(address?.layout.children.find((child) => child.name === "delivery_window")?.["init-value"], "${data.delivery_window}");
  assert.ok(address?.data?.checkout_error);
  assert.equal(address?.layout.children.some((child) => child.text === "${data.checkout_error}"), true);
  assert.ok(delivery?.data?.checkout_error);
  assert.equal(delivery?.layout.children.some((child) => child.text === "${data.checkout_error}"), true);
  const review = asset.screens.find((screen) => screen.id === "REVIEW");
  assert.equal(review?.layout.children.at(-2)?.text, "This does not place your order. You’ll review the full summary in chat, then choose Pay Now, Edit Checkout, or Cancel.");
  assert.equal((review?.layout.children.at(-1) as { label?: string } | undefined)?.label, "Review in WhatsApp");
  assert.doesNotMatch(assetText, /[^"\s] \$\{data\.[^}]+\}|\$\{data\.[^}]+\} [^"\s]/, "Flow copy must bind a complete dynamic value instead of mixing static text with a data reference");
  const fieldNames = asset.screens.flatMap((screen) => screen.layout.children.map((child) => String(child.name ?? ""))).filter(Boolean);
  assert.doesNotMatch(fieldNames.join(" "), /card.?number|cvv|bank.?login|\botp\b/i);
});

test("buyer-checkout completion contract rejects unsupported methods and injected authority fields", () => {
  const valid = {
    flow_type: BUYER_CHECKOUT_FLOW_KEY,
    flow_token: "signed-checkout-token",
    flow_session_id: "flow-session",
    store_id: "store-one",
    items_json: JSON.stringify([{ productVariantId: "variant-one", quantity: 1 }]),
    recipient_name: "Ada Buyer",
    line1: "1 Buyer Street",
    city: "Lekki",
    state: "Lagos",
    country: "Nigeria",
    delivery_window: "earliest_available",
    payment_method: "bank_transfer",
    quote_provider: "mock",
    quote_provider_reference: "quote-one",
    quote_service: "Standard",
    quote_fee: "250000",
    quote_currency: "NGN",
    quote_delivery_window: "Tomorrow",
    quote_pickup_address_id: "pickup-one",
    quote_expires_at: "2026-07-20T18:00:00.000Z",
  };
  assert.equal(validateBuyerCheckoutFlowResponse(valid).response.payment_method, "bank_transfer");
  for (const response of [
    { ...valid, payment_method: "card" },
    { ...valid, order_id: "order-other" },
    { ...valid, items_json: JSON.stringify([{ productVariantId: "variant-one", quantity: 0 }]) },
  ]) {
    assert.throws(() => validateBuyerCheckoutFlowResponse(response), WhatsAppFlowContractError);
  }
});

test("buyer-checkout product imagery fails closed to the Neo placeholder", async () => {
  const placeholder = await buyerCheckoutFlowImage(undefined);
  assert.match(placeholder, /^[A-Za-z0-9+/]+=*$/);
  assert.equal(await buyerCheckoutFlowImage("https://unapproved.example/product.png", []), placeholder);
  assert.equal(await buyerCheckoutFlowImage("data:image/png;base64,not-an-image"), placeholder);
});

test("delivery-address Flow response validation normalizes the versioned contract and the published legacy key", () => {
  const current = validateDeliveryAddressFlowResponse(address);
  assert.equal(current.legacy, false);
  assert.deepEqual(current.response, {
    flow_type: "address",
    flow_token: "signed-token",
    recipient_name: "Ada Buyer",
    line1: "1 Buyer Street",
    city: "Lekki",
    state: "Lagos",
    delivery_window: "earliest_available",
  });

  const legacy = validateDeliveryAddressFlowResponse({
    flow_type: "address",
    recipient_name: "Ada Buyer",
    line1: "1 Buyer Street",
    city: "Lekki",
    state: "Lagos",
  });
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.contract, DELIVERY_ADDRESS_FLOW_CONTRACT);
});

test("seller identity Flow accepts only an authenticated NIN submission with explicit consent", () => {
  const contract = whatsappFlowContract(SELLER_IDENTITY_FLOW_KEY, SELLER_IDENTITY_FLOW_VERSION);
  assert.equal(contract, SELLER_IDENTITY_FLOW_CONTRACT);
  assert.equal(contract.startScreen, SELLER_IDENTITY_FLOW_START_SCREEN);
  assert.equal(contract.tokenTtlSeconds, 900);
  assert.deepEqual(validateSellerIdentityFlowResponse({
    flow_key: SELLER_IDENTITY_FLOW_KEY,
    flow_version: SELLER_IDENTITY_FLOW_VERSION,
    screen: SELLER_IDENTITY_FLOW_START_SCREEN,
    flow_token: "signed-identity-token",
    legal_name: "Neo Test Merchant",
    nin: "70123456789",
    consent: "yes",
  }), {
    flow_type: SELLER_IDENTITY_FLOW_KEY,
    flow_token: "signed-identity-token",
    legal_name: "Neo Test Merchant",
    nin: "70123456789",
    consent: "yes",
  });
  for (const response of [
    { flow_type: SELLER_IDENTITY_FLOW_KEY, legal_name: "Neo Test Merchant", nin: "70123456789", consent: "yes" },
    { flow_type: SELLER_IDENTITY_FLOW_KEY, flow_token: "signed", legal_name: "Neo Test Merchant", nin: "1234", consent: "yes" },
    { flow_type: SELLER_IDENTITY_FLOW_KEY, flow_token: "signed", legal_name: "Neo Test Merchant", nin: "70123456789", consent: "no" },
    { flow_type: SELLER_IDENTITY_FLOW_KEY, flow_token: "signed", legal_name: "Neo Test Merchant", nin: "70123456789", consent: "yes", bvn: "12345678901" },
  ] as Array<Record<string, string>>) {
    assert.throws(() => validateSellerIdentityFlowResponse(response), WhatsAppFlowContractError);
  }
});

test("seller identity Meta asset contains NIN but never BVN or chat credential fields", () => {
  const assetText = readFileSync(new URL("../assets/whatsapp-flows/seller-verification.json", import.meta.url), "utf8");
  const asset = JSON.parse(assetText) as { screens: Array<{ id: string; layout: { children: Array<{ name?: string }> } }> };
  assert.equal(asset.screens[0]?.id, SELLER_IDENTITY_FLOW_START_SCREEN);
  assert.match(assetText, /"name": "nin"/);
  const fieldNames = asset.screens[0]?.layout.children.map((child) => child.name).filter(Boolean) ?? [];
  assert.deepEqual(fieldNames.sort(), ["consent", "legal_name", "nin"]);
  assert.doesNotMatch(fieldNames.join(" "), /bvn|card.?number|cvv|pin|otp/i);
});

test("delivery-address Flow rejects unknown keys, versions, screens, response fields, and missing required fields", () => {
  const cases: Array<[Record<string, string>, string]> = [
    [{ ...address, flow_type: "mystery" }, "unknown_flow_key"],
    [{ ...address, flow_key: DELIVERY_ADDRESS_FLOW_KEY, flow_type: "mystery" }, "unknown_flow_key"],
    [{ ...address, flow_version: "2" }, "unsupported_flow_version"],
    [{ ...address, screen: "OTHER_SCREEN" }, "unknown_flow_screen"],
    [{ ...address, injected_order_id: "order-other" }, "unknown_response_field"],
    [{ ...address, recipient_name: "" }, "missing_response_field"],
    [{ ...address, flow_contract_version: "2" }, "invalid_response_field"],
  ];

  for (const [response, expectedCode] of cases) {
    assert.throws(
      () => validateDeliveryAddressFlowResponse(response),
      (error) => error instanceof WhatsAppFlowContractError && error.code === expectedCode,
    );
  }
});
