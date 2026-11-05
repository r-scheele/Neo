import assert from "node:assert/strict";
import test from "node:test";

import {
  GROUNDED_RESPONSE_COMPOSER_VERSION,
  composeGroundedBuyerDiscoveryResponse,
  composeGroundedSellerOrderResponse,
  composeGroundedSellerPayoutResponse,
  composeGroundedSellerCustomerResponse,
  composeGroundedSellerWorkspaceStatusResponse,
  composeGroundedSellerProductResponse,
  composeGroundedPrivacyDeletionResponse,
  composeGroundedHumanSupportResponse,
  composeGroundedWorkflowResponse,
} from "../src/shared/conversation-response";

test("privacy intake composer distinguishes intake from deletion completion and keeps retention copy", () => {
  const fact = {
    authorization: {
      kind: "verified_identity" as const,
      chatSessionId: "session-1",
      sessionUserId: "buyer-1",
      actorUserId: "buyer-1",
      subjectUserId: "buyer-1",
    },
    privacyRequestId: "privacy-1",
    confirmationReference: "NEO-PRIV-0123456789ABCDEF",
    status: "pending" as const,
    duplicate: false,
    expectedHandling: "admin_review_required" as const,
    retentionDisclosure: "Some transaction, dispute, fraud-prevention, audit, or legal records may need to be retained.",
  };
  const response = composeGroundedPrivacyDeletionResponse({
    fact,
  });
  assert.equal(response.purpose, "privacy_deletion_intake_recorded");
  assert.equal(response.surface, "buttons");
  assert.equal(response.nextStep, "view_privacy_request_status");
  assert.match(response.body, /request is recorded/i);
  assert.match(response.body, /does not mean your data has already been deleted/i);
  assert.match(response.body, /may need to be retained/i);

  assert.throws(
    () => composeGroundedPrivacyDeletionResponse({
      fact: {
        ...fact,
        authorization: {
          kind: "verified_identity",
          chatSessionId: "session-1",
          sessionUserId: "buyer-1",
          actorUserId: "buyer-1",
          subjectUserId: "buyer-2",
        },
      },
    }),
    /verified subject/i,
  );
});

test("human support composer uses exact case, SLA, pause, and admin-resume facts", () => {
  const fact = {
    authorization: { kind: "verified_requester" as const, chatSessionId: "session-1", sessionUserId: "buyer-1", actorUserId: "buyer-1", requesterUserId: "buyer-1" },
    supportCaseId: "support-1",
    supportReference: "NEO-SUP-0123456789",
    status: "open" as const,
    duplicate: false,
    severity: "normal" as const,
    slaDueAt: "2026-07-17T18:00:00.000Z",
    slaStatus: "within_sla" as const,
    transcriptCheckpoint: { lastMessageId: "message-1", messageCount: 1, capturedAt: "2026-07-17T10:00:00.000Z" },
    resumeState: { roleContext: "buyer", currentIntent: "order_tracking", state: "order_tracking_needs_reference", stateVersion: 2 },
    automationScope: "conversation" as const,
    automationStatus: "paused" as const,
    expectedHandling: "assigned_admin_resume_required" as const,
  };
  const response = composeGroundedHumanSupportResponse({ fact });
  assert.equal(response.purpose, "human_support_opened");
  assert.equal(response.surface, "text");
  assert.equal(response.nextStep, "wait_for_human_support");
  assert.match(response.body, /NEO-SUP-0123456789/);
  assert.match(response.body, /paused/i);
  assert.match(response.body, /assigned support admin/i);
  assert.match(response.body, /within the current support SLA/i);

  const overdue = composeGroundedHumanSupportResponse({ fact: { ...fact, duplicate: true, slaStatus: "overdue" } });
  assert.equal(overdue.purpose, "human_support_already_open");
  assert.match(overdue.body, /past its current support SLA/i);

  const parallel = composeGroundedHumanSupportResponse({
    fact: {
      ...fact,
      automationScope: "none",
      automationStatus: "active",
      expectedHandling: "support_review_in_parallel",
    },
  });
  assert.equal(parallel.nextStep, "continue_or_wait_for_human_support");
  assert.match(parallel.body, /reviewing this in parallel/i);
  assert.match(parallel.body, /keep shopping, working, and tracking orders/i);

  const subject = composeGroundedHumanSupportResponse({
    fact: {
      ...fact,
      automationScope: "subject",
      automationStatus: "active",
      expectedHandling: "subject_review_required",
    },
  });
  assert.equal(subject.recovery, "continue_or_wait_for_human_support");
  assert.match(subject.body, /Only the affected support request is paused/i);

  assert.throws(() => composeGroundedHumanSupportResponse({
    fact: { ...fact, automationScope: "none", expectedHandling: "support_review_in_parallel" },
  }), /consistent automation-scope evidence/i);

  assert.throws(() => composeGroundedHumanSupportResponse({
    fact: { ...fact, authorization: { ...fact.authorization, requesterUserId: "buyer-2" } },
  }), /verified requester/i);
});

test("grounded composer builds result copy only from registered search facts", () => {
  const response = composeGroundedBuyerDiscoveryResponse({
    purpose: "catalogue_results",
    query: "brown handbag",
    matches: [{
      productId: "product-1",
      variantId: "variant-1",
      title: "Brown Leather Handbag",
      price: 25_000_00,
      availableForSale: 3,
    }],
    policyNotice: "I started a fresh search for the new product.",
    nativeCatalogue: false,
  });

  assert.equal(response.version, GROUNDED_RESPONSE_COMPOSER_VERSION);
  assert.equal(response.purpose, "catalogue_results");
  assert.equal(response.surface, "option_list");
  assert.equal(response.nextStep, "compare_and_select");
  assert.match(response.body, /^I started a fresh search/);
  assert.match(response.body, /best current matches/i);
  assert.deepEqual(response.groundedFacts[0], {
    source: "tool",
    sourceId: "search_products",
    kind: "catalogue_matches",
    value: {
      query: "brown handbag",
      count: 1,
      matches: [{
        productId: "product-1",
        variantId: "variant-1",
        title: "Brown Leather Handbag",
        price: 25_000_00,
        availableForSale: 3,
      }],
    },
  });
});

test("grounded composer selects the native catalogue only when that is the actual next step", () => {
  const response = composeGroundedBuyerDiscoveryResponse({
    purpose: "catalogue_results",
    query: "speaker",
    matches: [{ productId: "product-1", variantId: "variant-1", title: "Speaker", price: 10_000_00, availableForSale: 2 }],
    nativeCatalogue: true,
  });

  assert.equal(response.surface, "product_list");
  assert.equal(response.nextStep, "compare_and_select");
  assert.match(response.body, /best current matches/i);
  assert.match(response.body, /You’re looking for speaker/i);
});

test("grounded composer keeps the catalogue list first when the comparison Flow is available", () => {
  const response = composeGroundedBuyerDiscoveryResponse({
    purpose: "catalogue_results",
    query: "gadgets",
    matches: [{ productId: "product-1", variantId: "variant-1", title: "Speaker", price: 10_000_00, availableForSale: 2 }],
    nativeCatalogue: true,
    buyerCheckoutFlowAvailable: true,
  });

  assert.equal(response.surface, "product_list");
  assert.equal(response.nextStep, "compare_and_select");
  assert.match(response.body, /You’re looking for gadgets/i);
  assert.doesNotMatch(response.body, /complete the checkout review/i);
});

test("grounded composer gives no-result recovery through one relevant browse button", () => {
  const response = composeGroundedBuyerDiscoveryResponse({
    purpose: "catalogue_no_results",
    query: "Fitbit Air",
    matches: [],
    nativeCatalogue: true,
  });

  assert.equal(response.surface, "buttons");
  assert.equal(response.recovery, "change_search_or_browse");
  assert.equal(response.nextStep, "change_search_or_browse");
  assert.equal(response.body, "I couldn’t find ‘Fitbit Air’ in stock right now.");
});

test("grounded composer rejects result-count contradictions", () => {
  assert.throws(
    () => composeGroundedBuyerDiscoveryResponse({
      purpose: "catalogue_results",
      query: "speaker",
      matches: [],
      nativeCatalogue: false,
    }),
    /requires grounded matches/,
  );
  assert.throws(
    () => composeGroundedBuyerDiscoveryResponse({
      purpose: "catalogue_no_results",
      query: "speaker",
      matches: [{ productId: "p", variantId: "v", title: "Speaker", price: 1, availableForSale: 1 }],
      nativeCatalogue: false,
    }),
    /cannot contain matches/,
  );
});

test("grounded composer bounds unavailable selections to the current result set", () => {
  const response = composeGroundedBuyerDiscoveryResponse({
    purpose: "selection_unavailable",
    requestedSelection: 3,
    availableSelectionCount: 1,
  });

  assert.equal(response.surface, "option_list");
  assert.equal(response.recovery, "choose_current_option_or_search");
  assert.match(response.body, /Option 3 isn't in the current results/);
  assert.match(response.body, /Choose option 1/);
});

test("grounded composer recovers stale references with fresh-search text", () => {
  const response = composeGroundedBuyerDiscoveryResponse({
    purpose: "stale_reference",
    referenceType: "catalogue_product",
  });

  assert.equal(response.surface, "text");
  assert.equal(response.recovery, "refresh_search");
  assert.equal(response.nextStep, "search_again");
  assert.match(response.body, /Search again/);
});

test("grounded composer handles tool timeouts without exposing raw errors", () => {
  const response = composeGroundedBuyerDiscoveryResponse({
    purpose: "tool_unavailable",
    tool: "search_products",
    blocker: "tool_timeout:SELECT secret FROM products",
    query: "speaker",
  });

  assert.equal(response.surface, "text");
  assert.equal(response.recovery, "retry_search");
  assert.doesNotMatch(response.body, /select|secret/i);
  assert.deepEqual(response.groundedFacts[0]?.value, {
    blocker: "tool_timeout:select_secret_from_products",
    query: "speaker",
  });
});

test("grounded composer preserves state on model failure and asks for one retry", () => {
  const response = composeGroundedBuyerDiscoveryResponse({
    purpose: "model_unavailable",
    planner: "openai:gpt-candidate",
    retryTarget: "product_search",
  });

  assert.equal(response.surface, "text");
  assert.equal(response.recovery, "retry_search");
  assert.match(response.body, /made no commerce changes/i);
  assert.match(response.body, /send the product search again/i);
});

test("grounded composer selects category widgets only for a real browse next step", () => {
  const browse = composeGroundedBuyerDiscoveryResponse({
    purpose: "clarification",
    question: "What would you like to buy?",
    offersCategoryChoices: true,
  });
  const targeted = composeGroundedBuyerDiscoveryResponse({
    purpose: "clarification",
    question: "Did you mean Fitbit Air or an air fryer?",
    offersCategoryChoices: false,
  });

  assert.equal(browse.surface, "category_list");
  assert.equal(targeted.surface, "text");
  assert.equal(targeted.nextStep, "provide_product_or_browse");
});

test("grounded workflow composer records the actual checkout surface and next step", () => {
  const response = composeGroundedWorkflowResponse({
    purpose: "checkout_confirmation",
    groundedFacts: [{ source: "session", sourceId: "action-1", kind: "checkout_staged", value: { total: 50_000_00 } }],
    recovery: "review_confirmation",
    nextStep: "confirm_or_cancel",
    surface: "buttons",
    body: "Review the exact total, then confirm or cancel.",
  });

  assert.equal(response.version, GROUNDED_RESPONSE_COMPOSER_VERSION);
  assert.equal(response.purpose, "checkout_confirmation");
  assert.equal(response.surface, "buttons");
  assert.equal(response.nextStep, "confirm_or_cancel");
  assert.equal(response.groundedFacts[0]?.sourceId, "action-1");
});

test("grounded workflow composer refuses ungrounded legacy copy", () => {
  assert.throws(() => composeGroundedWorkflowResponse({
    purpose: "product_selected",
    groundedFacts: [],
    recovery: "none",
    nextStep: "add_to_cart",
    surface: "text",
    body: "Selection saved.",
  }), /requires at least one fact/);
});

test("grounded seller order composer requires merchant-bound authorization and discloses no denied facts", () => {
  const authorization = { kind: "verified_seller" as const, actorUserId: "owner-1", merchantOwnerUserId: "owner-1", merchantId: "merchant-1" };
  const list = composeGroundedSellerOrderResponse({
    purpose: "seller_order_list",
    fact: {
      authorization,
      orders: [{ orderId: "order-1", orderNumber: "NEO-20260717-ABC123", itemTitle: "Wig", total: 1_850_000, currency: "NGN", orderStatus: "paid", nextAction: "confirm_stock", nextActionLabel: "Accept order" }],
    },
    body: "Choose an order to review.",
  });
  assert.equal(list.surface, "option_list");
  assert.equal(list.nextStep, "choose_seller_order");

  assert.throws(() => composeGroundedSellerOrderResponse({
    purpose: "seller_order_detail",
    fact: {
      authorization: { ...authorization, merchantOwnerUserId: "owner-2" },
      orderId: "order-1",
      orderNumber: "NEO-20260717-ABC123",
      itemTitle: "Wig",
      total: 1_850_000,
      currency: "NGN",
      orderStatus: "paid",
      buyerPhoneNumber: "+2348000000000",
    },
    body: "Order detail.",
  }), /merchant-bound authorization/);

  const denied = composeGroundedSellerOrderResponse({
    purpose: "seller_order_access_denied",
    blocker: "seller_order_not_found_or_not_owned",
    body: "I could not open that seller order.",
  });
  assert.equal(denied.surface, "text");
  assert.deepEqual(denied.groundedFacts[0]?.value, { blocker: "seller_order_not_found_or_not_owned", factsDisclosed: false });
});

test("grounded seller payout composer validates persisted totals and discloses no denied facts", () => {
  const fact = {
    authorization: { kind: "verified_seller" as const, actorUserId: "owner-1", merchantOwnerUserId: "owner-1", merchantId: "merchant-1" },
    currency: "NGN" as const,
    itemCount: 1,
    totals: { held: 1_850_000 },
    heldBalance: 1_850_000,
    availableBalance: 0,
    eligibilityStatus: "not_started" as const,
    eligibilityReason: "Payout verification has not started.",
    readiness: "verification_required" as const,
    protectedDestination: "/seller/payout-verification" as const,
  };
  const summary = composeGroundedSellerPayoutResponse({ purpose: "seller_payout_summary", fact, body: "Payout summary." });
  assert.equal(summary.surface, "cta_url");
  assert.equal(summary.groundedFacts[0]?.sourceId, "get_seller_payout_summary");

  assert.throws(() => composeGroundedSellerPayoutResponse({
    purpose: "seller_payouts_empty",
    fact,
    body: "No payouts.",
  }), /does not match the persisted ledger outcome/);

  const denied = composeGroundedSellerPayoutResponse({
    purpose: "seller_payout_access_denied",
    blocker: "verified_seller_workspace_required",
    body: "Access denied.",
  });
  assert.deepEqual(denied.groundedFacts[0]?.value, { blocker: "verified_seller_workspace_required", factsDisclosed: false });
});

test("grounded seller customer composer binds list/detail facts and redacts denied reads", () => {
  const authorization = { kind: "verified_seller" as const, actorUserId: "owner-1", merchantOwnerUserId: "owner-1", merchantId: "merchant-1" };
  const customer = { buyerId: "buyer-1", displayName: "Ada", totalOrders: 2, totalSpent: 4_000_00, unpaidOrders: 1, segments: ["unpaid" as const, "repeat" as const], lastOrderAt: "2026-07-17T10:00:00.000Z" };
  const list = composeGroundedSellerCustomerResponse({ purpose: "seller_customer_list", fact: { authorization, customers: [customer] }, body: "Customers." });
  assert.equal(list.surface, "option_list");
  assert.equal(list.groundedFacts[0]?.sourceId, "list_seller_customers");
  const detail = composeGroundedSellerCustomerResponse({ purpose: "seller_customer_detail", fact: { authorization, ...customer, buyerPhoneNumber: "+2348000000001", confirmedOrders: 1 }, body: "Customer." });
  assert.equal(detail.surface, "buttons");
  const denied = composeGroundedSellerCustomerResponse({ purpose: "seller_customer_access_denied", blocker: "verified_seller_workspace_required", body: "Denied." });
  assert.deepEqual(denied.groundedFacts[0]?.value, { blocker: "verified_seller_workspace_required", factsDisclosed: false });
});

test("grounded seller workspace composer exposes only owner-bound status and protected availability", () => {
  const authorization = { kind: "verified_seller" as const, actorUserId: "owner-1", merchantOwnerUserId: "owner-1", merchantId: "merchant-1" };
  const fact = {
    authorization,
    merchantId: "merchant-1",
    merchantName: "Ada Shop",
    merchantStatus: "active" as const,
    verificationStatus: "pending" as const,
    storeId: "store-1",
    storeName: "Ada Shop",
    storeStatus: "active" as const,
    protectedNextStep: { available: true, destination: "/seller/payout-verification" as const, reason: "verification_pending" as const },
  };
  const status = composeGroundedSellerWorkspaceStatusResponse({ purpose: "seller_workspace_status", fact, body: "Current status." });
  assert.equal(status.surface, "cta_url");
  assert.equal(status.groundedFacts[0]?.sourceId, "get_seller_workspace_status");
  assert.throws(() => composeGroundedSellerWorkspaceStatusResponse({
    purpose: "seller_workspace_status",
    fact: { ...fact, merchantId: "other-merchant" },
    body: "Current status.",
  }), /owner-bound merchant and store fact/);
  const denied = composeGroundedSellerWorkspaceStatusResponse({ purpose: "seller_workspace_access_denied", blocker: "verified_seller_store_required", body: "Denied." });
  assert.deepEqual(denied.groundedFacts[0]?.value, { blocker: "verified_seller_store_required", factsDisclosed: false });
});

test("grounded seller product composer binds catalogue and draft facts to the authenticated merchant", () => {
  const authorization = { kind: "verified_seller" as const, actorUserId: "owner-1", merchantOwnerUserId: "owner-1", merchantId: "merchant-1" };
  const catalogue = composeGroundedSellerProductResponse({
    purpose: "seller_catalogue_empty",
    fact: { authorization, merchantId: "merchant-1", store: { id: "store-1", name: "Ada Shop", status: "active" }, summary: { totalProducts: 0, publishedProducts: 0, activeVariants: 0, availableForSale: 0 }, items: [] },
    body: "No listings.",
  });
  assert.equal(catalogue.groundedFacts[0]?.sourceId, "list_seller_catalogue");
  const draft = composeGroundedSellerProductResponse({
    purpose: "seller_product_draft",
    fact: { authorization, merchantId: "merchant-1", store: { id: "store-1", name: "Ada Shop", status: "active" }, listingState: "ready_for_confirmation", draft: { step: "confirm", title: "Indigo dress", category: "fashion", description: "Indigo dress", price: 2500000, stock: 3 } },
    body: "Draft ready.",
  });
  assert.equal(draft.surface, "buttons");
  assert.throws(() => composeGroundedSellerProductResponse({
    purpose: "seller_product_draft",
    fact: { authorization, merchantId: "other-merchant", store: { id: "store-1", name: "Ada Shop", status: "active" }, listingState: "collecting_details", draft: { step: "details" } },
    body: "Draft.",
  }), /owner-bound checkpoint evidence/);
  const denied = composeGroundedSellerProductResponse({ purpose: "seller_product_access_denied", tool: "list_seller_catalogue", blocker: "verified_seller_workspace_required", body: "Denied." });
  assert.deepEqual(denied.groundedFacts[0]?.value, { blocker: "verified_seller_workspace_required", factsDisclosed: false });
});
