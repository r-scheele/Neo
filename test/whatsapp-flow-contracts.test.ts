import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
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
  validatePaymentMethodFlowResponse,
  validateSellerIdentityFlowResponse,
  whatsappFlowContract,
  WhatsAppFlowContractError,
} from "../src/whatsapp-flow-contracts";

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
