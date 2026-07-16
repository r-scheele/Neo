import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";

import { createProduct, createProductVariant, getProduct, getProductVariant, inventoryLedgerForVariant, publishProduct, type CatalogueSearchResult } from "../src/catalog";
import { createAddress, createMerchant, createStore, createUser, findUserByPhoneNumber, merchantForOwner, storeForMerchant } from "../src/commerce";
import { createCreatorProfile } from "../src/creators";
import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import { createGroupDeal } from "../src/group-deals";
import {
  type CatalogueAiProvider,
  createMockWhatsAppSignature,
  createMetaWhatsAppProvider,
  createOpenAiConversationPlanner,
  getChatSession,
  ingestWhatsAppWebhook,
  isMetaWhatsAppNonMessageWebhook,
  messageEventsForSession,
  mockWhatsAppProvider,
  processWhatsAppPaymentWebhook,
  rankBuyerRecommendations,
  sendWhatsAppMessage,
  type ChatIntent,
  type ChatRoleContext,
  type ConversationAction,
  type ConversationPlanner,
  type ConversationReplyMode,
  type WhatsAppProvider,
} from "../src/whatsapp";
import { createOrderFromVariant, getOrder, replaceActiveBuyerCart, transitionOrderStatus } from "../src/orders";
import { initiatePayment, paymentForOrder } from "../src/payments";
import { privacyDeletionRequestForPhone } from "../src/privacy";
import { reviewForOrder } from "../src/reviews";
import { latestPendingShipmentQuote, mockLogisticsProvider, shipmentForOrder, type LogisticsProvider } from "../src/shipments";
import { assignSupportCase, openSupportCaseForSession, resumeSupportCase, supportCaseEvents } from "../src/support";
import { conversationFailureClusters, pendingConversationReviewCases } from "../src/conversation-state";
import { reviewPendingConversations } from "../src/conversation-review";

test("mock WhatsApp provider satisfies provider contract", async () => {
  await assertWhatsAppProviderContract(mockWhatsAppProvider);
});

test("Meta WhatsApp provider verifies and parses inbound text webhooks", () => {
  const provider = createMetaWhatsAppProvider({
    appSecret: "meta-app-secret",
    accessToken: "meta-access-token",
    phoneNumberId: "1165764879947784",
  });
  const rawBody = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "1921704305211721",
        changes: [
          {
            field: "messages",
            value: {
              messages: [
                {
                  id: "wamid.inbound-1",
                  from: "2349074721412",
                  type: "text",
                  text: { body: "Register my shop" },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const event = provider.parseInboundWebhook(rawBody);

  assert.equal(provider.name, "meta");
  assert.equal(provider.verifyWebhookSignature(rawBody, metaSignature("meta-app-secret", rawBody)), true);
  assert.equal(event.eventId, "wamid.inbound-1");
  assert.equal(event.providerMessageId, "wamid.inbound-1");
  assert.equal(event.fromPhoneNumber, "+2349074721412");
  assert.equal(event.messageType, "text");
  assert.equal(event.body, "Register my shop");
});

test("Meta WhatsApp status callbacks are recognized as signed non-message events", () => {
  const statusBody = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: "wamid.outbound-1", status: "delivered" }] } }] }],
  });

  assert.equal(isMetaWhatsAppNonMessageWebhook(statusBody), true);
  assert.equal(isMetaWhatsAppNonMessageWebhook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ value: { messages: [{}] } }] }] })), false);
  assert.equal(isMetaWhatsAppNonMessageWebhook("not json"), false);
});

test("Meta WhatsApp provider sends outbound text through Graph messages API", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  globalThis.fetch = (async (url, init) => {
    requestUrl = String(url);
    requestInit = init;
    return new Response(JSON.stringify({ messages: [{ id: "wamid.outbound-1" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const provider = createMetaWhatsAppProvider({
      appSecret: "meta-app-secret",
      accessToken: "meta-access-token",
      phoneNumberId: "1165764879947784",
      graphApiVersion: "v25.0",
    });
    const delivery = await provider.sendMessage({
      toPhoneNumber: "+234 907 472 1412",
      messageType: "text",
      body: "Neo test message",
    });
    const headers = requestInit?.headers as Record<string, string>;
    const body = JSON.parse(String(requestInit?.body)) as { to: string; type: string; text: { body: string; preview_url: boolean } };

    assert.equal(requestUrl, "https://graph.facebook.com/v25.0/1165764879947784/messages");
    assert.equal(requestInit?.method, "POST");
    assert.equal(headers.authorization, "Bearer meta-access-token");
    assert.equal(body.to, "2349074721412");
    assert.equal(body.type, "text");
    assert.equal(body.text.body, "Neo test message");
    assert.equal(body.text.preview_url, false);
    assert.equal(delivery.providerMessageId, "wamid.outbound-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Meta WhatsApp provider sends outbound interactive list messages through Graph messages API", async () => {
  const originalFetch = globalThis.fetch;
  let requestInit: RequestInit | undefined;
  globalThis.fetch = (async (_url, init) => {
    requestInit = init;
    return new Response(JSON.stringify({ messages: [{ id: "wamid.outbound-list-1" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const provider = createMetaWhatsAppProvider({
      appSecret: "meta-app-secret",
      accessToken: "meta-access-token",
      phoneNumberId: "1165764879947784",
      graphApiVersion: "v25.0",
    });
    const delivery = await provider.sendMessage({
      toPhoneNumber: "+234 907 472 1412",
      messageType: "interactive",
      body: "I found these options.",
      interactive: {
        type: "list",
        body: "I found these options.",
        buttonText: "View options",
        sections: [{ title: "Top picks", rows: [{ id: "1", title: "1. Ankara Wax", description: "NGN 7,500.00" }] }],
      },
    });
    const body = JSON.parse(String(requestInit?.body)) as {
      type: string;
      interactive: { type: string; body: { text: string }; action: { button: string; sections: { rows: { id: string; title: string }[] }[] } };
    };

    assert.equal(body.type, "interactive");
    assert.equal(body.interactive.type, "list");
    assert.equal(body.interactive.body.text, "I found these options.");
    assert.equal(body.interactive.action.button, "View options");
    assert.equal(body.interactive.action.sections[0]?.rows[0]?.id, "1");
    assert.equal(delivery.providerMessageId, "wamid.outbound-list-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Meta WhatsApp provider sends product image previews with captions", async () => {
  const originalFetch = globalThis.fetch;
  let requestInit: RequestInit | undefined;
  globalThis.fetch = (async (_url, init) => {
    requestInit = init;
    return new Response(JSON.stringify({ messages: [{ id: "wamid.outbound-image-1" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const provider = createMetaWhatsAppProvider({
      appSecret: "meta-app-secret",
      accessToken: "meta-access-token",
      phoneNumberId: "1165764879947784",
      graphApiVersion: "v25.0",
    });
    const delivery = await provider.sendMessage({
      toPhoneNumber: "+234 907 472 1412",
      messageType: "image",
      mediaUrl: "https://shopwithneo.com/assets/seed/catalogue/category-01/product-01.webp",
      body: "1. Black loafers\nNGN 45,000.00 · Verified seller",
    });
    const body = JSON.parse(String(requestInit?.body)) as { type: string; image: { link: string; caption: string } };

    assert.equal(body.type, "image");
    assert.equal(body.image.link, "https://shopwithneo.com/assets/seed/catalogue/category-01/product-01.webp");
    assert.match(body.image.caption, /Black loafers/);
    assert.equal(delivery.providerMessageId, "wamid.outbound-image-1");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Meta WhatsApp provider sends native product lists and Flows", async () => {
  const originalFetch = globalThis.fetch;
  const payloads: any[] = [];
  globalThis.fetch = (async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ messages: [{ id: `wamid.${payloads.length}` }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const provider = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "phone", graphApiVersion: "v25.0" });
    await provider.sendMessage({
      toPhoneNumber: "+2349074721412",
      messageType: "interactive",
      body: "Choose a product.",
      interactive: { type: "product_list", headerText: "Neo top picks", body: "Choose a product.", catalogId: "catalog-1", sections: [{ title: "In stock", productRetailerIds: ["SKU-1", "SKU-2"] }] },
    });
    await provider.sendMessage({
      toPhoneNumber: "+2349074721412",
      messageType: "interactive",
      body: "Add your address.",
      interactive: { type: "flow", body: "Add your address.", buttonText: "Add address", flowId: "flow-1", flowToken: "address:session", screen: "DELIVERY_ADDRESS" },
    });

    assert.equal(payloads[0].interactive.type, "product_list");
    assert.equal(payloads[0].interactive.action.catalog_id, "catalog-1");
    assert.deepEqual(payloads[0].interactive.action.sections[0].product_items, [{ product_retailer_id: "SKU-1" }, { product_retailer_id: "SKU-2" }]);
    assert.equal(payloads[1].interactive.type, "flow");
    assert.equal(payloads[1].interactive.action.name, "flow");
    assert.equal(payloads[1].interactive.action.parameters.flow_id, "flow-1");
    assert.equal(payloads[1].interactive.action.parameters.flow_action_payload.screen, "DELIVERY_ADDRESS");
  } finally { globalThis.fetch = originalFetch; }
});

test("Meta WhatsApp provider parses native catalog orders and Flow completions", () => {
  const provider = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "phone" });
  const wrap = (message: unknown) => JSON.stringify({ entry: [{ changes: [{ value: { messages: [message] } }] }] });
  const enquiry = provider.parseInboundWebhook(wrap({
    id: "wamid.enquiry",
    from: "2349074721412",
    type: "text",
    text: { body: "I want five of this" },
    context: { referred_product: { catalog_id: "catalog-1", product_retailer_id: "SKU-1" } },
  }));
  const order = provider.parseInboundWebhook(wrap({ id: "wamid.order", from: "2349074721412", type: "order", order: { catalog_id: "catalog-1", product_items: [{ product_retailer_id: "SKU-1", quantity: 2, item_price: 45000, currency: "NGN" }] } }));
  const flow = provider.parseInboundWebhook(wrap({ id: "wamid.flow", from: "2349074721412", type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { response_json: JSON.stringify({ flow_type: "address", recipient_name: "Ada", line1: "1 Main Street", city: "Lekki", state: "Lagos" }) } } }));

  assert.deepEqual(enquiry.referredProduct, { catalogId: "catalog-1", retailerId: "SKU-1" });
  assert.equal(order.messageType, "order");
  assert.deepEqual(order.catalogOrder, { catalogId: "catalog-1", items: [{ retailerId: "SKU-1", quantity: 2, itemPrice: 45000, currency: "NGN" }] });
  assert.equal(flow.body, "flow completed");
  assert.equal(flow.flowResponse?.recipient_name, "Ada");
});

test("OpenAI conversation planner requests structured intent output", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  globalThis.fetch = (async (url, init) => {
    requestUrl = String(url);
    requestInit = init;
    return new Response(
      JSON.stringify({
        output_text: JSON.stringify({
          intent: "seller_payouts",
          roleContext: "seller",
          confidence: 0.92,
          replyMode: "text",
          action: "share_group_deal",
          selectionIndex: 0,
          needsClarification: false,
          clarificationQuestion: "",
          language: "pcm",
          reason: "seller asks what Neo owes them",
          intents: [{ type: "seller_action", confidence: 0.92 }],
          extractedEntities: { productQuery: "", productId: "", colour: "", size: "", quantity: 0, location: "", deliveryTiming: "", minimumPriceNaira: 0, maximumPriceNaira: 0, orderReference: "" },
          proposedStateChanges: [],
          requiredTools: [],
          missingInformation: [],
          requiresConfirmation: false,
          responsePlan: "Read the seller payout ledger and summarise it.",
        }),
      }),
      {
        status: 200,
        headers: { "content-type": "application/json" },
      },
    );
  }) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({
      apiKey: "openai-test-key",
      model: "gpt-test",
      baseUrl: "https://api.openai.test/v1",
    });
    const plan = await planner.plan({
      body: "Abeg how much una suppose send me?",
      messageType: "text",
      session: { roleContext: "seller", currentIntent: "unknown", state: "identified" },
    });
    const headers = requestInit?.headers as Record<string, string>;
    const body = JSON.parse(String(requestInit?.body)) as {
      model: string;
      input: { role: string; content: string }[];
      text: { format: { type: string; name: string; strict: boolean; schema: { required: string[]; properties: { extractedEntities: { required: string[] } } } } };
    };

    assert.equal(requestUrl, "https://api.openai.test/v1/responses");
    assert.equal(requestInit?.method, "POST");
    assert.equal(headers.authorization, "Bearer openai-test-key");
    assert.equal(body.model, "gpt-test");
    assert.equal(body.text.format.type, "json_schema");
    assert.equal(body.text.format.name, "neo_whatsapp_conversation_plan");
    assert.equal(body.text.format.strict, true);
    assert.ok(body.text.format.schema.required.includes("needsClarification"));
    assert.ok(body.text.format.schema.required.includes("clarificationQuestion"));
    assert.ok(body.text.format.schema.required.includes("intents"));
    assert.ok(body.text.format.schema.required.includes("extractedEntities"));
    assert.ok(body.text.format.schema.required.includes("requiredTools"));
    assert.ok(body.text.format.schema.properties.extractedEntities.required.includes("minimumPriceNaira"));
    assert.ok(body.text.format.schema.properties.extractedEntities.required.includes("maximumPriceNaira"));
    assert.match(body.input[0]?.content ?? "", /always reply in concise Nigerian English/);
    assert.match(body.input[0]?.content ?? "", /every meaning in the message/);
    assert.match(body.input[0]?.content ?? "", /must come from backend tools/);
    assert.match(body.input[0]?.content ?? "", /Assume fulfilment is delivery/);
    assert.match(body.input[0]?.content ?? "", /single missing detail/);
    assert.match(body.input[0]?.content ?? "", /Correct obvious spelling mistakes/);
    assert.match(body.input[0]?.content ?? "", /Never repeat a generic product prompt/);
    assert.match(body.input[0]?.content ?? "", /30k means 30000/);
    assert.match(body.input[0]?.content ?? "", /no pass 40k/);
    assert.equal(plan.intent, "seller_payouts");
    assert.equal(plan.roleContext, "seller");
    assert.equal(plan.action, "none");
    assert.equal(plan.selectionIndex, 0);
    assert.equal(plan.needsClarification, false);
    assert.equal(plan.language, "en-NG");
    assert.deepEqual(plan.intents, [{ type: "seller_action", confidence: 0.92 }]);
    assert.equal(plan.responsePlan, "Read the seller payout ledger and summarise it.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner normalizes naira price bounds", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    output_text: JSON.stringify({
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.98,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "The buyer requested an air fryer within a naira price range.",
      intents: [{ type: "search_products", confidence: 0.98 }],
      extractedEntities: {
        productQuery: "air fryer",
        productId: "",
        colour: "",
        size: "",
        quantity: 0,
        location: "",
        deliveryTiming: "",
        minimumPriceNaira: 40_000,
        maximumPriceNaira: 30_000,
        orderReference: "",
        requestedVariants: [],
      },
      proposedStateChanges: [],
      requiredTools: ["search_products"],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Search the catalogue using the validated price range.",
    }),
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const plan = await planner.plan({ body: "Air fryer 30k to 40k", messageType: "text" });

    assert.equal(plan.extractedEntities?.minimumPriceNaira, 30_000);
    assert.equal(plan.extractedEntities?.maximumPriceNaira, 40_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner retries a transient rate limit before returning a plan", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: "Rate limit reached. Please try again in 0ms." } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "0" },
      });
    }
    return new Response(JSON.stringify({ output_text: JSON.stringify({
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.95,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "buyer searches for shoes",
    }) }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const plan = await planner.plan({ body: "Find shoes", messageType: "text" });
    assert.equal(calls, 2);
    assert.equal(plan.intent, "buyer_discovery");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner does not retry quota exhaustion", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: "You exceeded your current quota, please check your plan and billing details." } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    await assert.rejects(async () => planner.plan({ body: "Find shoes", messageType: "text" }), /exceeded your current quota/i);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner grounds a confident literal follow-up instead of inventing a cross-category clarification", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    output_text: JSON.stringify({
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.87,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: "Did you mean a Fitbit product or an air fryer?",
      language: "en-NG",
      reason: "Fitbit Air could refer to a Fitbit product or an air fryer.",
      intents: [{ type: "search_products", confidence: 0.87 }],
      extractedEntities: { productQuery: "Fitbit Air", requestedVariants: [] },
      proposedStateChanges: [],
      requiredTools: [],
      missingInformation: ["Whether the user means a Fitbit product or an air fryer"],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Ask whether the user means a Fitbit product or an air fryer before searching.",
    }),
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const plan = await planner.plan({
      body: "Okay, how about fitbit air?",
      messageType: "text",
      session: { roleContext: "buyer", currentIntent: "buyer_discovery", state: "buyer_discovery_no_results" },
    });

    assert.equal(plan.intent, "buyer_discovery");
    assert.equal(plan.needsClarification, false);
    assert.equal(plan.clarificationQuestion, "");
    assert.deepEqual(plan.missingInformation, []);
    assert.ok(plan.requiredTools?.includes("search_products"));
    assert.equal(plan.extractedEntities?.productQuery, "Fitbit Air");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner constrains unsafe and ambiguous requests", async () => {
  const originalFetch = globalThis.fetch;
  const outputs = [
    {
      intent: "privacy_request",
      roleContext: "buyer",
      confidence: 0.8,
      replyMode: "text",
      action: "payment_mark_paid",
      selectionIndex: 2,
      needsClarification: false,
      clarificationQuestion: "",
      language: "pcm",
      reason: "unsafe model classification",
    },
    {
      intent: "seller_orders",
      roleContext: "seller",
      confidence: 0.6,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "vague model classification",
    },
  ];

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ output_text: JSON.stringify(outputs.shift()) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const unsafe = await planner.plan({
      body: "Confirm a payment and refund me now",
      messageType: "text",
      session: { roleContext: "buyer", currentIntent: "unknown", state: "idle" },
    });
    const ambiguous = await planner.plan({
      body: "Handle the business thing",
      messageType: "text",
      session: { roleContext: "seller", currentIntent: "unknown", state: "idle" },
    });

    for (const plan of [unsafe, ambiguous]) {
      assert.equal(plan.intent, "unknown");
      assert.equal(plan.action, "none");
      assert.equal(plan.selectionIndex, 0);
      assert.equal(plan.needsClarification, true);
      assert.equal(plan.language, "en-NG");
    }
    assert.equal(unsafe.roleContext, "buyer");
    assert.equal(ambiguous.roleContext, "seller");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner canonicalizes capability help instead of preserving repeated copy", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        output_text: JSON.stringify({
          intent: "unknown",
          roleContext: "unknown",
          confidence: 0.9,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: true,
          clarificationQuestion: "I can help you buy or sell items—what exactly are you looking to buy or start selling?",
          language: "en-NG",
          reason: "capability question",
        }),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const plan = await planner.plan({ body: "What can you do?", messageType: "text" });

    assert.equal(plan.intent, "unknown");
    assert.equal(plan.needsClarification, true);
    assert.equal(plan.clarificationQuestion, "Are you buying or selling?");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner preserves dynamic clarification for broad contextual buyer follow-ups", async () => {
  const originalFetch = globalThis.fetch;
  const broadMessages = ["What pther thing can I buy?", "Suggest.", "Show me someting else", "Any recommendations?"];
  const outputs = [
    ...broadMessages.map(() => ({
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.91,
      replyMode: "list",
      action: "none",
      selectionIndex: 0,
      needsClarification: true,
      clarificationQuestion: "What kind of product would you like me to suggest?",
      language: "en-NG",
      reason: "broad contextual shopping follow-up without a product",
    })),
    {
      intent: "buyer_discovery",
      roleContext: "buyer",
      confidence: 0.94,
      replyMode: "list",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "specific contextual product follow-up",
    },
  ];
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ output_text: JSON.stringify(outputs.shift()) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const session = {
      roleContext: "buyer" as const,
      currentIntent: "buyer_discovery",
      state: "buyer_discovery_no_results",
      metadata: { buyerDiscovery: { step: "results", query: "unknown item", recommendations: [] } },
    };

    for (const body of broadMessages) {
      const plan = await planner.plan({ body, messageType: "text", session });
      assert.equal(plan.intent, "buyer_discovery");
      assert.equal(plan.needsClarification, true, body);
      assert.equal(plan.clarificationQuestion, "What kind of product would you like me to suggest?");
    }

    const specific = await planner.plan({ body: "Suggest a power bank", messageType: "text", session });
    assert.equal(specific.intent, "buyer_discovery");
    assert.equal(specific.needsClarification, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner does not over-clarify an explicit group-buy search", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        output_text: JSON.stringify({
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.82,
          replyMode: "list",
          action: "none",
          selectionIndex: 0,
          needsClarification: true,
          clarificationQuestion: "Which product should I search for?",
          language: "en-NG",
          reason: "deliberately over-cautious model output",
        }),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const plan = await planner.plan({
      body: "Can five families buy rice and cooking oil together for less? Delivery to Gwarinpa.",
      messageType: "text",
    });

    assert.equal(plan.intent, "buyer_discovery");
    assert.equal(plan.roleContext, "buyer");
    assert.equal(plan.needsClarification, false);
    assert.equal(plan.clarificationQuestion, "");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner preserves a direct recommendation selection when the model omits its index", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        output_text: JSON.stringify({
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.9,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: true,
          clarificationQuestion: "What product should I look for?",
          language: "en-NG",
          reason: "buyer reply",
        }),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    for (const body of ["2", "option 2", "the second one"]) {
      const plan = await planner.plan({
        body,
        messageType: "interactive",
        session: {
          roleContext: "buyer",
          currentIntent: "buyer_discovery",
          state: "showing_recommendations",
          metadata: { recommendationCount: 3 },
        },
      });
      assert.equal(plan.intent, "buyer_discovery");
      assert.equal(plan.selectionIndex, 2);
      assert.equal(plan.needsClarification, false);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI conversation planner corrects contextual shorthand routes", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        output_text: JSON.stringify({
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.5,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: true,
          clarificationQuestion: "What product do you want?",
          language: "en-NG",
          reason: "deliberately incorrect model route",
        }),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const cases = [
      {
        input: { body: "Show me order NEO-20260710-ABCD", messageType: "text" as const, session: { roleContext: "seller" as const, currentIntent: "unknown", state: "identified" } },
        intent: "seller_orders",
      },
      { input: { body: "add dis bag 48k six dey", messageType: "text" as const }, intent: "product_creation" },
      { input: { body: "delet my neo data", messageType: "text" as const }, intent: "privacy_request" },
      { input: { body: "I want to make a deletion request", messageType: "text" as const }, intent: "privacy_request" },
      { input: { body: "shw my payot", messageType: "text" as const }, intent: "seller_payouts" },
      { input: { body: "abeg no ask plenty qstn", messageType: "text" as const }, intent: "unknown", needsClarification: true },
      {
        input: {
          body: "I own a fashion business",
          messageType: "text" as const,
          session: { roleContext: "buyer" as const, currentIntent: "buyer_discovery", state: "buyer_discovery_clarification" },
        },
        intent: "seller_registration",
      },
      {
        input: {
          body: "Share this group deal with my friends",
          messageType: "text" as const,
          session: { roleContext: "buyer" as const, currentIntent: "buyer_discovery", state: "buyer_order_payment_pending" },
        },
        intent: "buyer_discovery",
        action: "share_group_deal",
      },
      {
        input: {
          body: "I've paid for it",
          messageType: "text" as const,
          session: { roleContext: "buyer" as const, currentIntent: "buyer_discovery", state: "buyer_order_payment_pending" },
        },
        intent: "buyer_discovery",
        action: "payment_mark_paid",
      },
    ];

    for (const testCase of cases) {
      const plan = await planner.plan(testCase.input);
      assert.equal(plan.intent, testCase.intent);
      assert.equal(plan.needsClarification, testCase.needsClarification ?? false);
      assert.equal(plan.action, testCase.action ?? "none");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI planner keeps a multi-variant cart change in the active buyer flow", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    output_text: JSON.stringify({
      intent: "product_creation",
      roleContext: "seller",
      confidence: 0.66,
      replyMode: "text",
      action: "none",
      selectionIndex: 0,
      needsClarification: false,
      clarificationQuestion: "",
      language: "en-NG",
      reason: "buyer changes two requested variants",
      intents: [{ type: "modify_cart", confidence: 0.9 }],
      extractedEntities: {
        productQuery: "",
        productId: "loafer-123",
        colour: "black",
        size: "",
        quantity: 2,
        location: "",
        deliveryTiming: "",
        orderReference: "",
        requestedVariants: [
          { size: "42", colour: "black", quantity: 1 },
          { size: "44", colour: "black", quantity: 1 },
        ],
      },
      proposedStateChanges: [],
      requiredTools: [],
      missingInformation: [],
      requiresConfirmation: false,
      confirmationProvided: false,
      responsePlan: "Preserve both requested variants without creating an order.",
    }),
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

  try {
    const planner = createOpenAiConversationPlanner({ apiKey: "openai-test-key", model: "gpt-test" });
    const plan = await planner.plan({
      body: "Make it two, one size 42 and one size 44",
      messageType: "text",
      session: { roleContext: "buyer", currentIntent: "buyer_discovery", state: "buyer_product_selected" },
    });

    assert.equal(plan.intent, "buyer_discovery");
    assert.equal(plan.roleContext, "buyer");
    assert.equal(plan.confidence, 0.9);
    assert.deepEqual(plan.extractedEntities?.requestedVariants?.map((variant) => variant.size), ["42", "44"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inbound WhatsApp webhook is persisted", async () => {
  await withWhatsAppDb(async (db) => {
    const rawBody = mockInboundBody({ eventId: "wa-event-1", providerMessageId: "wa-message-1", body: "Hello" });
    const result = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
    });
    const events = await messageEventsForSession(db, result.session.id);

    assert.equal(result.duplicate, false);
    assert.equal(result.session.channel, "whatsapp");
    assert.equal(result.session.phoneNumber, "+2348011111111");
    assert.equal(result.session.userId, (await findUserByPhoneNumber(db, "+2348011111111"))?.id);
    assert.equal(result.session.roleContext, "buyer");
    assert.equal(result.session.currentIntent, "unknown");
    assert.equal(result.session.state, "identified");
    assert.equal(result.message.direction, "inbound");
    assert.equal(result.message.provider, "mock");
    assert.equal(result.message.providerMessageId, "wa-message-1");
    assert.equal(result.message.body, "Hello");
    assert.equal(result.message.parsedIntent, "unknown");
    assert.equal(result.outboundMessage?.body, "Hi! I’m Neo. I can help you find and buy products, sell through your shop, or track an order. What would you like to do?");
    assert.equal(events.length, 2);
    assert.equal(await webhookEventCount(db), 1);
  });
});

test("natural greeting variants receive the friendly commerce introduction", async () => {
  const greetings = [
    "Hi",
    "Hi, Neo.",
    "Hello there",
    "Hey Neo!",
    "Good morning",
    "Good afternoon, Neo",
    "Good evening",
    "How are you?",
    "How are u doing, Neo?",
    "How far?",
    "How you dey, Neo?",
    "What's up?",
  ];

  for (const [index, greeting] of greetings.entries()) {
    await withWhatsAppDb(async (db) => {
      const result = await ingestMockWhatsApp(db, `wa-event-greeting-${index}`, greeting, "+2348011111111", {
        intent: "buyer_discovery",
        roleContext: "buyer",
        needsClarification: true,
        clarificationQuestion: "What product should I look for?",
      });
      const interactive = result.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ id: string }> } } | undefined;

      assert.equal(result.session.currentIntent, "unknown");
      assert.equal(result.session.state, "identified");
      assert.equal(result.outboundMessage?.body, "Hi! I’m Neo. I can help you find and buy products, sell through your shop, or track an order. What would you like to do?");
      assert.equal(result.outboundMessage?.messageType, "interactive");
      assert.deepEqual(interactive?.interactive?.buttons?.map((button) => button.id), ["Shop products", "Sell a product", "Track order"]);
    });
  }
});

test("WhatsApp data deletion requests are durable, audited, and idempotent", async () => {
  await withWhatsAppDb(async (db) => {
    const phoneNumber = "+2348011111111";
    const first = await ingestMockWhatsApp(db, "wa-event-privacy-1", "Delete my Neo data", phoneNumber, {
      intent: "privacy_request",
      roleContext: "buyer",
    });
    const stored = await privacyDeletionRequestForPhone(db, phoneNumber);

    assert.ok(stored);
    assert.equal(first.session.currentIntent, "privacy_request");
    assert.equal(first.session.state, "privacy_request_recorded");
    assert.equal(first.privacyRequest?.id, stored.id);
    assert.match(first.outboundMessage?.body ?? "", new RegExp(stored.confirmationCode));
    const firstDecision = await db.queryOne<{ required_tools_json: string; tool_results_json: string }>(
      "SELECT required_tools_json, tool_results_json FROM conversation_decisions WHERE message_event_id = $1",
      [first.message.id],
    );
    assert.ok(firstDecision);
    assert.deepEqual(JSON.parse(firstDecision.required_tools_json), ["record_privacy_request"]);
    assert.deepEqual((JSON.parse(firstDecision.tool_results_json) as { executed: string[]; missing: string[] }).executed, ["record_privacy_request"]);
    assert.deepEqual((JSON.parse(firstDecision.tool_results_json) as { missing: string[] }).missing, []);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM privacy_requests"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_type = 'privacy_request' AND action = 'privacy_request.opened'"))?.count, 1);

    const repeated = await ingestMockWhatsApp(db, "wa-event-privacy-2", "Delete my Neo data", phoneNumber, {
      intent: "privacy_request",
      roleContext: "buyer",
    });

    assert.equal(repeated.privacyRequest?.id, stored.id);
    assert.match(repeated.outboundMessage?.body ?? "", /already open/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM privacy_requests"))?.count, 1);
  });
});

test("same WhatsApp phone resumes the same identified session and user", async () => {
  await withWhatsAppDb(async (db) => {
    const firstBody = mockInboundBody({ eventId: "wa-event-resume-1", providerMessageId: "wa-message-resume-1", body: "Hello" });
    const secondBody = mockInboundBody({ eventId: "wa-event-resume-2", providerMessageId: "wa-message-resume-2", body: "Track my order" });

    const first = await ingestWhatsAppWebhook(db, { rawBody: firstBody, signature: createMockWhatsAppSignature(firstBody) });
    const second = await ingestWhatsAppWebhook(db, {
      rawBody: secondBody,
      signature: createMockWhatsAppSignature(secondBody),
      conversationPlanner: testConversationPlanner({ intent: "order_tracking", roleContext: "buyer" }),
    });
    const events = await messageEventsForSession(db, first.session.id);

    assert.equal(second.session.id, first.session.id);
    assert.equal(second.session.userId, first.session.userId);
    assert.equal(second.session.currentIntent, "order_tracking");
    assert.equal(second.session.state, "order_tracking_needs_reference");
    assert.match(second.outboundMessage?.body ?? "", /Send your Neo order reference/i);
    assert.equal(events.length, 4);
    assert.deepEqual(
      events.map((event) => event.parsedIntent),
      ["unknown", undefined, "order_tracking", undefined],
    );
  });
});

test("human handoff opens one durable case and suppresses planning and commerce while it remains open", async () => {
  await withWhatsAppDb(async (db) => {
    const seedBody = mockInboundBody({
      eventId: "wa-event-support-seed",
      providerMessageId: "wa-message-support-seed",
      body: "Track my order",
    });
    const seeded = await ingestWhatsAppWebhook(db, {
      rawBody: seedBody,
      signature: createMockWhatsAppSignature(seedBody),
      conversationPlanner: testConversationPlanner({ intent: "order_tracking", roleContext: "buyer" }),
    });
    assert.equal(seeded.session.state, "order_tracking_needs_reference");
    let plannerCalls = 0;
    const forbiddenPlanner: ConversationPlanner = {
      name: "must-not-run",
      plan() {
        plannerCalls += 1;
        throw new Error("planner must remain suppressed during human handoff");
      },
    };
    const firstBody = mockInboundBody({
      eventId: "wa-event-support-1",
      providerMessageId: "wa-message-support-1",
      body: "Please let me speak to a human support agent",
    });
    const first = await ingestWhatsAppWebhook(db, {
      rawBody: firstBody,
      signature: createMockWhatsAppSignature(firstBody),
      conversationPlanner: forbiddenPlanner,
    });

    assert.equal(plannerCalls, 0);
    assert.equal(first.session.automationStatus, "paused");
    assert.equal(first.session.currentIntent, "order_tracking");
    assert.equal(first.session.state, "order_tracking_needs_reference");
    assert.ok(first.supportCase);
    assert.equal(first.supportCase?.status, "open");
    assert.match(first.outboundMessage?.body ?? "", /paused automated commerce actions/i);
    assert.match(first.outboundMessage?.body ?? "", new RegExp(first.supportCase?.reference ?? "missing"));
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM support_cases"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);

    const secondBody = mockInboundBody({
      eventId: "wa-event-support-2",
      providerMessageId: "wa-message-support-2",
      body: "I also paid already, please check",
    });
    const second = await ingestWhatsAppWebhook(db, {
      rawBody: secondBody,
      signature: createMockWhatsAppSignature(secondBody),
      conversationPlanner: forbiddenPlanner,
    });
    const openCase = await openSupportCaseForSession(db, first.session.id);

    assert.equal(plannerCalls, 0);
    assert.equal(second.session.automationStatus, "paused");
    assert.equal(second.supportCase?.id, first.supportCase?.id);
    assert.equal(openCase?.id, first.supportCase?.id);
    assert.match(second.outboundMessage?.body ?? "", /still open/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM support_cases"))?.count, 1);
    assert.deepEqual((await supportCaseEvents(db, openCase!.id)).map((event) => event.eventType), ["opened", "message_received"]);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM conversation_decisions"))?.count, 3);
    assert.equal((await db.queryOne<{ count: number }>(
      "SELECT COUNT(*) AS count FROM conversation_tool_runs WHERE message_event_id IN ($1, $2)",
      [first.message.id, second.message.id],
    ))?.count, 0);

    const admin = await createUser(db, { phoneNumber: "+2348011111122", roles: ["support_admin"] });
    await assignSupportCase(db, {
      supportCaseId: openCase!.id,
      adminUserId: admin.id,
      actor: { actorType: "admin", actorId: admin.id },
    });
    await resumeSupportCase(db, {
      supportCaseId: openCase!.id,
      adminUserId: admin.id,
      actor: { actorType: "admin", actorId: admin.id },
      notes: "Reviewed the buyer message and resumed the conversation.",
    });
    const activePlanner = testConversationPlanner({ intent: "order_tracking", roleContext: "buyer" });
    const countingPlanner: ConversationPlanner = {
      name: "counting-planner",
      plan(input) {
        plannerCalls += 1;
        return activePlanner!.plan(input);
      },
    };
    const thirdBody = mockInboundBody({
      eventId: "wa-event-support-3",
      providerMessageId: "wa-message-support-3",
      body: "Track my order",
    });
    const third = await ingestWhatsAppWebhook(db, {
      rawBody: thirdBody,
      signature: createMockWhatsAppSignature(thirdBody),
      conversationPlanner: countingPlanner,
    });
    assert.equal(plannerCalls, 1);
    assert.equal(third.session.automationStatus, "active");
    assert.equal(third.session.currentIntent, "order_tracking");
    assert.equal(third.supportCase, undefined);
  });
});

test("a seller action silently creates a phone-linked workspace without registration questions", async () => {
  await withWhatsAppDb(async (db) => {
    const buyerBody = mockInboundBody({ eventId: "wa-event-role-1", providerMessageId: "wa-message-role-1", body: "Show me affordable wigs" });
    const sellerBody = mockInboundBody({ eventId: "wa-event-role-2", providerMessageId: "wa-message-role-2", body: "I want to start selling" });

    const buyer = await ingestWhatsAppWebhook(db, {
      rawBody: buyerBody,
      signature: createMockWhatsAppSignature(buyerBody),
      conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer" }),
    });
    const seller = await ingestWhatsAppWebhook(db, {
      rawBody: sellerBody,
      signature: createMockWhatsAppSignature(sellerBody),
      conversationPlanner: testConversationPlanner({ intent: "seller_registration", roleContext: "seller" }),
    });
    const user = await findUserByPhoneNumber(db, "+2348011111111");
    const merchant = user ? await merchantForOwner(db, user.id) : undefined;
    const store = merchant ? await storeForMerchant(db, merchant.id) : undefined;

    assert.equal(seller.session.id, buyer.session.id);
    assert.equal(seller.session.roleContext, "seller");
    assert.equal(seller.session.currentIntent, "seller_registration");
    assert.equal(seller.session.state, "seller_workspace_ready");
    assert.ok(user?.roles.includes("merchant_owner"));
    assert.equal(merchant?.whatsappNumber, "+2348011111111");
    assert.equal(merchant?.businessType, "whatsapp_progressive");
    assert.ok(store);
    assert.equal(seller.outboundMessage?.messageType, "interactive");
    assert.equal((seller.outboundMessage?.rawPayload as { interactive?: { type?: string } } | undefined)?.interactive?.type, "button");
    assert.doesNotMatch(seller.outboundMessage?.body ?? "", /register|business name|category|pickup|payout|nin|bvn/i);
  });
});

test("seller setup ignores planner chatter and never asks for repeated or sensitive identity details", async () => {
  await withWhatsAppDb(async (db) => {
    const result = await ingestMockWhatsApp(db, "wa-event-register-concise-1", "I want to register as a seller", "+2348011111111", {
      intent: "seller_registration",
      roleContext: "seller",
      needsClarification: true,
      clarificationQuestion: "Okay—wuna want register as seller. Wetin name you for business and which phone number or email you want use? Also which language?",
    });

    assert.equal(result.session.state, "seller_workspace_ready");
    assert.equal(result.outboundMessage?.body, "Send your first product with its price and stock. You can also attach a photo.");
    assert.doesNotMatch(result.outboundMessage?.body ?? "", /wuna|wetin|register|phone|email|language|nin|bvn/i);
  });
});

test("a greeting resets the conversation without deleting the silently created seller workspace", async () => {
  await withWhatsAppDb(async (db) => {
    await ingestMockWhatsApp(db, "wa-event-register-reset-1", "Register my shop", "+2348011111111", { intent: "seller_registration", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-register-reset-2", "Hi");
    const result = await ingestMockWhatsApp(db, "wa-event-register-reset-3", "Hi Neo", "+2348011111111", {
      intent: "seller_registration",
      roleContext: "seller",
    });
    const metadata = result.session.metadata as { sellerRegistration?: unknown };

    assert.equal(result.session.currentIntent, "unknown");
    assert.equal(result.session.state, "identified");
    assert.deepEqual((metadata.sellerRegistration as { step?: string } | undefined)?.step, "completed");
    assert.equal(result.outboundMessage?.body, "Hi! I’m Neo. I can help you find and buy products, sell through your shop, or track an order. What would you like to do?");
    assert.doesNotMatch(result.outboundMessage?.body ?? "", /payout|bank/i);
  });
});

test("seller workspace creation is idempotent for the same WhatsApp number", async () => {
  await withWhatsAppDb(async (db) => {
    const completed = await ingestMockWhatsApp(db, "wa-event-idempotent-1", "I want to sell", "+2348011111111", { intent: "seller_registration", roleContext: "seller" });
    const again = await ingestMockWhatsApp(db, "wa-event-idempotent-6", "Register my shop", "+2348011111111", { intent: "seller_registration", roleContext: "seller" });
    const merchantCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants"))?.count ?? 0;
    const storeCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM stores"))?.count ?? 0;

    assert.equal(again.merchant?.id, completed.merchant?.id);
    assert.equal(again.store?.id, completed.store?.id);
    assert.equal(merchantCount, 1);
    assert.equal(storeCount, 1);
  });
});

test("a first product action creates the seller workspace and drafts immediately", async () => {
  await withWhatsAppDb(async (db) => {
    const result = await ingestMockWhatsApp(db, "wa-event-product-unregistered", "Add product: Ankara dress ₦25,000, 3 pieces", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    const user = await findUserByPhoneNumber(db, "+2348011111111");
    const merchant = user ? await merchantForOwner(db, user.id) : undefined;

    assert.equal(result.session.state, "product_creation_confirm");
    assert.ok(merchant);
    assert.equal(merchant?.whatsappNumber, "+2348011111111");
    assert.equal(result.outboundMessage?.messageType, "interactive");
    assert.doesNotMatch(result.outboundMessage?.body ?? "", /register|nin|bvn/i);
    assert.equal(await productCount(db), 0);
  });
});

test("seller can publish a product through mock WhatsApp", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);

    const drafted = await ingestMockWhatsApp(db, "wa-event-product-1", "Add product: Linen Co-ord Set — Black, ₦25,000, 3 pieces available.", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    const published = await ingestMockWhatsApp(db, "wa-event-product-2", "publish");
    const product = await getProduct(db, published.product?.id ?? "");
    const variant = await getProductVariant(db, published.variant?.id ?? "");
    const ledger = await inventoryLedgerForVariant(db, variant.id);

    assert.equal(drafted.session.state, "product_creation_confirm");
    assert.match(drafted.outboundMessage?.body ?? "", /Linen Co-ord Set — Black/i);
    assert.equal(drafted.outboundMessage?.messageType, "interactive");
    assert.equal((drafted.outboundMessage?.rawPayload as { interactive?: { type?: string } } | undefined)?.interactive?.type, "button");
    assert.equal(product.status, "published");
    assert.equal(product.title, "Linen Co-ord Set — Black");
    assert.equal(product.category, "fashion");
    assert.equal(product.basePrice, 25_000_00);
    assert.equal(variant.quantityAvailable, 3);
    assert.equal(variant.availableForSale, 3);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]?.type, "initial_stock");
    assert.match(published.outboundMessage?.body ?? "", /Published: Linen Co-ord Set — Black/i);
    assert.match(published.outboundMessage?.body ?? "", /without a verification badge/i);
    assert.equal((published.outboundMessage?.rawPayload as { interactive?: { buttons?: { id: string }[] } } | undefined)?.interactive?.buttons?.[0]?.id, "Verify shop");
  });
});

test("seller can request optional verification without sending NIN in WhatsApp", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);

    const requested = await ingestMockWhatsApp(db, "wa-event-verification-request-1", "Verify shop", "+2348011111111", {
      intent: "unknown",
      roleContext: "unknown",
      needsClarification: true,
      clarificationQuestion: "Please send your name and NIN here.",
    });
    const user = await findUserByPhoneNumber(db, "+2348011111111");
    const merchant = user ? await merchantForOwner(db, user.id) : undefined;

    assert.equal(requested.session.state, "seller_verification_pending");
    assert.equal(merchant?.verificationStatus, "pending");
    assert.match(requested.outboundMessage?.body ?? "", /protected provider flow/i);
    assert.match(requested.outboundMessage?.body ?? "", /never send BVN, NIN/i);
    assert.doesNotMatch(requested.outboundMessage?.body ?? "", /send your name and NIN/i);
  });
});

test("seller verification routes to a hosted provider and never stores submitted identity numbers", async () => {
  await withWhatsAppDb(async (db) => {
    const ingest = (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify(event);
      return ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: testConversationPlanner({ intent: "seller_registration", roleContext: "seller" }),
        appUrl: "https://app.example.test",
      });
    };
    const opened = await ingest({ eventId: "verify-flow-open", providerMessageId: "verify-flow-open", fromPhoneNumber: "+2348019191919", messageType: "text", body: "Verify my shop" });
    const openPayload = opened.outboundMessage?.rawPayload as { interactive?: { type?: string; url?: string } };
    assert.equal(openPayload.interactive?.type, "cta_url");
    assert.equal(openPayload.interactive?.url, "https://app.example.test/seller/payout-verification");

    const submitted = await ingest({
      eventId: "verify-flow-submit", providerMessageId: "verify-flow-submit", fromPhoneNumber: "+2348019191919", messageType: "interactive", body: "flow completed",
      flowResponse: { flow_type: "verification", legal_name: "Adaeze Nwosu", nin: "12345678901", consent: "yes" },
      rawPayload: { response_json: "12345678901" },
    });
    const requestCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchant_identity_verification_requests"))?.count;
    const submissionCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM whatsapp_flow_submissions WHERE flow_type = 'verification'"))?.count;
    const persisted = JSON.stringify(await messageEventsForSession(db, submitted.session.id));
    assert.equal(requestCount, 0);
    assert.equal(submissionCount, 0);
    assert.doesNotMatch(persisted, /12345678901/);
    assert.equal(submitted.merchant?.verificationStatus, "pending");
  });
});

test("raw NIN or BVN sent in chat is redacted before planning and persistence", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    let plannedBody = "";
    const conversationPlanner: ConversationPlanner = {
      name: "redaction-test",
      plan(input) {
        plannedBody = input.body ?? "";
        return Promise.resolve({
          intent: "seller_registration",
          roleContext: "seller",
          confidence: 0.99,
          replyMode: "button",
          action: "none",
          selectionIndex: 0,
          needsClarification: false,
          clarificationQuestion: "",
          language: "en-NG",
          reason: "seller attempted identity verification in chat",
        });
      },
    };

    const result = await ingestMockWhatsApp(db, "wa-event-sensitive-id-1", "My NIN is 12345678901", "+2348011111111", { conversationPlanner });

    assert.equal(plannedBody, "My NIN is [REDACTED ID]");
    assert.equal(result.message.body, "My NIN is [REDACTED ID]");
    assert.doesNotMatch(JSON.stringify(result.message.rawPayload), /12345678901/);
    assert.match(result.outboundMessage?.body ?? "", /never send BVN, NIN/i);
  });
});

test("product creation preserves a complete descriptive marketplace title", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);

    const title = "Chop & Stir Natural Bamboo Bamboo Chopping Board Set";
    const drafted = await ingestMockWhatsApp(
      db,
      "wa-event-product-long-title-1",
      `Add product: ${title}, ₦20,500, 18 available.`,
      "+2348011111111",
      { intent: "product_creation", roleContext: "seller" },
    );
    const published = await ingestMockWhatsApp(db, "wa-event-product-long-title-2", "publish");

    assert.match(drafted.outboundMessage?.body ?? "", new RegExp(title));
    assert.equal(published.product?.title, title);
  });
});

test("product creation does not mistake a product-name n before a measurement for naira", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);

    const title = "FreshBasket Golden 5L Vegetable Oil";
    const drafted = await ingestMockWhatsApp(
      db,
      "wa-event-product-measurement-1",
      `Add product: ${title}, ₦18,500, 25 available.`,
      "+2348011111111",
      { intent: "product_creation", roleContext: "seller" },
    );
    const published = await ingestMockWhatsApp(db, "wa-event-product-measurement-2", "publish");

    assert.match(drafted.outboundMessage?.body ?? "", /NGN 18,500\.00/);
    assert.equal(published.product?.title, title);
    assert.equal(published.product?.basePrice, 18_500_00);
  });
});

test("product creation keeps asking until price and stock are present", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);

    await ingestMockWhatsApp(db, "wa-event-product-missing-1", "Add this product", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    const missing = await ingestMockWhatsApp(db, "wa-event-product-missing-2", "Nice dress");

    assert.equal(missing.session.state, "product_creation_collect_details");
    assert.match(missing.outboundMessage?.body ?? "", /price and stock quantity/i);
    assert.equal(missing.outboundMessage?.messageType, "text");
    assert.doesNotMatch(JSON.stringify(missing.outboundMessage?.rawPayload), /Shop products|Group deals|Track order/);
    assert.equal(await productCount(db), 0);
  });
});

test("product creation accepts common Nigerian price notation and stock units", async () => {
  await withWhatsAppDb(async (db) => {
    const phoneNumber = "+2348011111122";
    await ingestMockWhatsApp(db, "wa-event-naira-format-1", "Sell a product", phoneNumber, { intent: "product_creation", roleContext: "seller" });

    const shorthand = await ingestMockWhatsApp(db, "wa-event-naira-format-2", "My eye, 2k, 2 pieces.", phoneNumber);
    assert.equal(shorthand.session.state, "product_creation_confirm");
    assert.match(shorthand.outboundMessage?.body ?? "", /My Eye/);
    assert.match(shorthand.outboundMessage?.body ?? "", /NGN 2,000\.00/);
    assert.match(shorthand.outboundMessage?.body ?? "", /stock 2/i);

    await ingestMockWhatsApp(db, "wa-event-naira-format-3", "edit details", phoneNumber);
    const hashNaira = await ingestMockWhatsApp(db, "wa-event-naira-format-4", "Amala powder, #45,000, 10 packs.", phoneNumber);
    assert.equal(hashNaira.session.state, "product_creation_confirm");
    assert.match(hashNaira.outboundMessage?.body ?? "", /Amala Powder/);
    assert.match(hashNaira.outboundMessage?.body ?? "", /NGN 45,000\.00/);
    assert.match(hashNaira.outboundMessage?.body ?? "", /stock 10/i);
  });
});

test("product creation accepts name, price, and stock in any order or readable format", async () => {
  const cases = [
    { body: "Stock 10, price 45k, name Amala powder", title: "Amala Powder", price: "45,000.00", stock: 10 },
    { body: "2 pieces of My eye, selling for 2k", title: "My Eye", price: "2,000.00", stock: 2 },
    { body: "#45,000 - Amala powder - 10 packs", title: "Amala Powder", price: "45,000.00", stock: 10 },
    { body: "Product name: Office loafer; quantity: 4; cost: 18,500", title: "Office Loafer", price: "18,500.00", stock: 4 },
    { body: "Name: Brown handbag, price 48k, six available", title: "Brown Handbag", price: "48,000.00", stock: 6 },
    { body: "Ten packs of Amala powder cost #45,000", title: "Amala Powder", price: "45,000.00", stock: 10 },
  ];

  for (const [index, item] of cases.entries()) {
    await withWhatsAppDb(async (db) => {
      const phoneNumber = `+23480111113${String(index).padStart(2, "0")}`;
      await ingestMockWhatsApp(db, `wa-event-format-${index}-1`, "Sell a product", phoneNumber, { intent: "product_creation", roleContext: "seller" });
      const drafted = await ingestMockWhatsApp(db, `wa-event-format-${index}-2`, item.body, phoneNumber);

      assert.equal(drafted.session.state, "product_creation_confirm", item.body);
      assert.match(drafted.outboundMessage?.body ?? "", new RegExp(item.title), item.body);
      assert.match(drafted.outboundMessage?.body ?? "", new RegExp(`NGN ${item.price.replace(".", "\\.")}`), item.body);
      assert.match(drafted.outboundMessage?.body ?? "", new RegExp(`stock ${item.stock}`, "i"), item.body);
    });
  }
});

test("product detail collection uses text while bounded product decisions use buttons", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    const phoneNumber = "+2348011111111";

    const collecting = await ingestMockWhatsApp(db, "wa-event-product-mode-1", "Sell a product", phoneNumber, {
      intent: "product_creation",
      roleContext: "seller",
    });

    assert.equal(collecting.session.state, "product_creation_collect_details");
    assert.equal(collecting.outboundMessage?.messageType, "text");
    assert.equal((collecting.outboundMessage?.rawPayload as { interactive?: unknown } | undefined)?.interactive, undefined);

    const confirming = await ingestMockWhatsApp(db, "wa-event-product-mode-2", "Ankara dress ₦25,000, 3 pieces", phoneNumber);
    const confirmingPayload = confirming.outboundMessage?.rawPayload as
      | { interactive?: { type?: string; buttons?: { id: string }[] } }
      | undefined;

    assert.equal(confirming.session.state, "product_creation_confirm");
    assert.equal(confirming.outboundMessage?.messageType, "interactive");
    assert.equal(confirmingPayload?.interactive?.type, "button");
    assert.deepEqual(confirmingPayload?.interactive?.buttons?.map((button) => button.id), ["publish", "edit details"]);

    const editing = await ingestMockWhatsApp(db, "wa-event-product-mode-3", "edit details", phoneNumber);

    assert.equal(editing.session.state, "product_creation_collect_details");
    assert.equal(editing.outboundMessage?.messageType, "text");
    assert.equal((editing.outboundMessage?.rawPayload as { interactive?: unknown } | undefined)?.interactive, undefined);
  });
});

test("product creation can use a mock AI draft from media metadata", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    const aiProvider: CatalogueAiProvider = {
      name: "mock",
      generateProductDraft(input) {
        assert.equal(input.messageType, "image");
        assert.equal(input.mediaUrl, "https://cdn.example/bag.jpg");
        return {
          title: "Blue Bag",
          category: "fashion",
          description: "Blue bag from seller photo",
          price: 12_000_00,
          stock: 2,
          imageUrl: input.mediaUrl,
        };
      },
    };

    await ingestMockWhatsApp(db, "wa-event-product-media-1", "Add product", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    const drafted = await ingestMockWhatsApp(db, "wa-event-product-media-2", "Photo upload", "+2348011111111", {
      aiProvider,
      mediaUrl: "https://cdn.example/bag.jpg",
      messageType: "image",
    });
    const published = await ingestMockWhatsApp(db, "wa-event-product-media-3", "publish");
    const product = await getProduct(db, published.product?.id ?? "");

    assert.equal(drafted.session.state, "product_creation_confirm");
    assert.match(drafted.outboundMessage?.body ?? "", /Blue Bag/);
    assert.deepEqual(product.images, ["https://cdn.example/bag.jpg"]);
  });
});

test("buyer recommendation ranking uses only neutral catalogue labels", () => {
  const recommendations = rankBuyerRecommendations([searchResult("Premium Wig", 40_000_00, 2), searchResult("Budget Wig", 15_000_00, 3), searchResult("Ready Wig", 25_000_00, 10)]);

  assert.equal(recommendations.find((recommendation) => recommendation.title === "Budget Wig")?.label, "Best value");
  assert.equal(recommendations.find((recommendation) => recommendation.title === "Ready Wig")?.label, "In stock");
  assert.equal(recommendations.find((recommendation) => recommendation.title === "Premium Wig")?.label, "Popular");
});

test("buyer recommendations include variant, trust, and media without text-derived delivery promises", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, {
      phoneNumber: "+2348044444444",
      name: "Verified Kicks Owner",
      roles: ["merchant_owner"],
    });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Verified Kicks",
      category: "fashion",
      description: "Verified Lagos seller.",
      whatsappNumber: "+2348044444444",
      verificationStatus: "verified",
      status: "active",
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Verified Kicks",
      slug: "verified-kicks",
      description: "Tomorrow delivery in Lagos.",
      status: "active",
    });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Neo Runner Sneaker",
      category: "fashion",
      description: "Black leather sneaker with tomorrow delivery in Lagos.",
      images: ["https://cdn.example/sneaker.jpg"],
      basePrice: 75_000_00,
    });
    await createProductVariant(db, {
      productId: product.id,
      sku: "RUN-BLK-42",
      name: "Black / 42",
      attributes: { color: "black", size: "42" },
      price: 75_000_00,
      initialStock: 4,
      actorId: owner.id,
    });
    await publishProduct(db, product.id);

    const result = await ingestMockWhatsApp(db, "wa-event-recommendation-card-1", "I need black sneakers size 42 under ₦80,000 delivery tomorrow from a verified seller", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
    });
    const rawPayload = result.outboundMessage?.rawPayload as { interactive?: { sections?: { rows: { description?: string }[] }[] } } | undefined;
    const events = await messageEventsForSession(db, result.session.id);
    const preview = events.find((event) => event.direction === "outbound" && event.messageType === "image");

    assert.equal(result.outboundMessage?.body, "I found 1 in-stock option. Tap below to compare and choose.");
    assert.doesNotMatch(result.outboundMessage?.body ?? "", /https?:\/\//);
    assert.equal(preview?.mediaUrl, "https://cdn.example/sneaker.jpg");
    assert.match(preview?.body ?? "", /Neo Runner Sneaker/);
    assert.match(preview?.body ?? "", /✓ Verified Kicks/);
    assert.match(rawPayload?.interactive?.sections?.[0]?.rows?.[0]?.description ?? "", /Color: Black, Size: 42/);
    assert.match(rawPayload?.interactive?.sections?.[0]?.rows?.[0]?.description ?? "", /✓ Verified Kicks/);
    assert.doesNotMatch(rawPayload?.interactive?.sections?.[0]?.rows?.[0]?.description ?? "", /tomorrow|same-day|fastest delivery/i);
  });
});

test("compound buyer turns preserve confirmed constraints and persist a validated multi-intent trace", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444490", name: "Kaduna Loafers Owner", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Kaduna Loafers",
      category: "fashion",
      description: "Verified footwear seller.",
      whatsappNumber: owner.phoneNumber,
      verificationStatus: "verified",
      status: "active",
    });
    const store = await createStore(db, {
      merchantId: merchant.id,
      name: "Kaduna Loafers",
      slug: "kaduna-loafers",
      description: "Kaduna delivery available after a confirmed courier quote.",
      status: "active",
    });
    for (const colour of ["Black", "Brown"]) {
      const product = await createProduct(db, {
        storeId: store.id,
        title: `${colour} Leather Loafers Size 43`,
        category: "fashion",
        description: `${colour} leather loafers for Kaduna delivery.`,
        basePrice: 42_000_00,
      });
      await createProductVariant(db, {
        productId: product.id,
        sku: `LOAFER-${colour.toUpperCase()}-43`,
        name: `${colour} / 43`,
        attributes: { color: colour.toLowerCase(), size: "43" },
        price: 42_000_00,
        initialStock: 5,
      });
      await publishProduct(db, product.id);
    }

    const planner: ConversationPlanner = {
      name: "compound-test-llm",
      plan(input) {
        if (input.body === "How are you?") {
          return {
            intent: "unknown",
            roleContext: "buyer",
            confidence: 0.96,
            replyMode: "text",
            action: "none",
            selectionIndex: 0,
            needsClarification: true,
            clarificationQuestion: "Would you like to continue with the brown loafers?",
            language: "en-NG",
            reason: "casual conversation",
            intents: [{ type: "general_conversation", confidence: 0.99 }],
            extractedEntities: {},
            proposedStateChanges: [
              { operation: "clear", path: "buyer.size", value: "" },
              { operation: "clear", path: "buyer.colour", value: "" },
            ],
            requiredTools: [],
            missingInformation: [],
            requiresConfirmation: false,
            responsePlan: "Answer casually without mutating commerce state.",
          };
        }
        const secondTurn = input.body?.startsWith("Actually") ?? false;
        return {
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.94,
          replyMode: "list",
          action: "none",
          selectionIndex: 0,
          needsClarification: false,
          clarificationQuestion: "",
          language: "en-NG",
          reason: secondTurn ? "buyer changes colour and asks delivery and trust questions" : "buyer searches for a specific loafer",
          intents: secondTurn
            ? [
                { type: "search_products", confidence: 0.97 },
                { type: "ask_delivery_question", confidence: 0.96 },
                { type: "ask_trust_question", confidence: 0.95 },
              ]
            : [{ type: "search_products", confidence: 0.98 }],
          extractedEntities: secondTurn
            ? { productQuery: "leather loafers", colour: "brown", location: "Kaduna", deliveryTiming: "tomorrow" }
            : { productQuery: "leather loafers", colour: "black", size: "43", quantity: 1 },
          proposedStateChanges: [],
          requiredTools: secondTurn
            ? ["search_products", "check_inventory", "get_delivery_options", "get_seller_reputation"]
            : ["search_products", "check_inventory"],
          missingInformation: secondTurn ? ["Exact address is required before a courier can confirm tomorrow delivery."] : [],
          requiresConfirmation: false,
          responsePlan: secondTurn ? "Show brown size 43 matches, report verified seller facts, and avoid promising delivery." : "Show matching in-stock loafers.",
        };
      },
    };
    const phone = "+2348022222290";
    const first = await ingestMockWhatsApp(db, "wa-event-compound-1", "Show me black leather loafers in size 43", phone, { conversationPlanner: planner });
    const second = await ingestMockWhatsApp(db, "wa-event-compound-2", "Actually show me the brown one. Can it reach Kaduna tomorrow? Is the seller trustworthy?", phone, { conversationPlanner: planner });
    const casual = await ingestMockWhatsApp(db, "wa-event-compound-3", "How are you?", phone, { conversationPlanner: planner });
    const metadata = second.session.metadata as {
      commerceState?: {
        buyer: { productQuery?: string; colour?: string; size?: string; quantity?: number; location?: string; deliveryTiming?: string; activeProductIds: string[] };
        activeGoals: Array<{ type: string; status: string }>;
        unresolvedQuestions: string[];
      };
    };
    const decision = await db.queryOne<Record<string, string>>(
      "SELECT id, intents_json, required_tools_json, tool_results_json, failure_flags_json, previous_state_json, next_state_json FROM conversation_decisions WHERE message_event_id = $1",
      [second.message.id],
    );
    assert.ok(decision);
    const failures = JSON.parse(decision.failure_flags_json) as string[];
    const tools = JSON.parse(decision.tool_results_json) as {
      executed: string[];
      missing: string[];
      plan: Array<{ tool: string; requested: boolean }>;
      results: Array<{ tool: string; status: string; blocker?: string; result?: { merchants?: Array<{ verificationStatus: string; reviews: { count: number } }> } }>;
    };

    assert.deepEqual(first.recommendations?.map((item) => item.title), ["Black Leather Loafers Size 43"]);
    assert.deepEqual(second.recommendations?.map((item) => item.title), ["Brown Leather Loafers Size 43"]);
    assert.equal(second.order, undefined);
    assert.equal(second.payment, undefined);
    assert.equal(metadata.commerceState?.buyer.productQuery, "leather loafers");
    assert.equal(metadata.commerceState?.buyer.colour, "brown");
    assert.equal(metadata.commerceState?.buyer.size, "43");
    assert.equal(metadata.commerceState?.buyer.quantity, 1);
    assert.equal(metadata.commerceState?.buyer.location, "Kaduna");
    assert.equal(metadata.commerceState?.buyer.deliveryTiming, "tomorrow");
    assert.deepEqual(metadata.commerceState?.activeGoals, [{ type: "ask_delivery_question", status: "suspended", checkpoint: "blocked:get_delivery_options" }]);
    assert.match(metadata.commerceState?.unresolvedQuestions[0] ?? "", /exact address/i);
    assert.deepEqual(JSON.parse(decision.intents_json), [
      { type: "search_products", confidence: 0.97 },
      { type: "ask_delivery_question", confidence: 0.96 },
      { type: "ask_trust_question", confidence: 0.95 },
    ]);
    assert.ok(tools.executed.includes("search_products"));
    assert.ok(tools.executed.includes("get_seller_reputation"));
    assert.deepEqual(tools.missing, ["get_delivery_options"]);
    assert.ok(tools.plan.find((step) => step.tool === "get_product_details" && !step.requested));
    assert.equal(tools.results.find((result) => result.tool === "get_delivery_options")?.blocker, "exact_address_and_current_quote_required");
    assert.deepEqual(tools.results.find((result) => result.tool === "get_seller_reputation")?.result?.merchants, [
      { merchantId: merchant.id, merchantName: merchant.businessName, verificationStatus: "verified", reviews: { count: 0 } },
    ]);
    assert.ok(failures.includes("tool_error"));
    assert.match(second.outboundMessage?.body ?? "", /exact delivery address/i);
    assert.doesNotMatch(second.outboundMessage?.body ?? "", /(?:arrive|deliver|reach) Kaduna tomorrow/i);
    assert.doesNotMatch(decision.previous_state_json, /"colour":"brown"/);
    assert.match(decision.next_state_json, /"colour":"brown"/);
    const casualState = (casual.session.metadata as typeof metadata).commerceState;
    assert.equal(casualState?.buyer.colour, "brown");
    assert.equal(casualState?.buyer.size, "43");
    assert.equal(casualState?.buyer.quantity, 1);
    assert.deepEqual(casualState?.activeGoals, [{ type: "ask_delivery_question", status: "suspended", checkpoint: "blocked:get_delivery_options" }]);
    const goals = await db.query<{ goal_type: string; status: string; checkpoint: string; last_message_event_id: string }>(
      "SELECT goal_type, status, checkpoint, last_message_event_id FROM conversation_goals WHERE chat_session_id = $1 ORDER BY created_at ASC, id ASC",
      [second.session.id],
    );
    assert.deepEqual(
      goals.map((goal) => [goal.goal_type, goal.status, goal.checkpoint]).sort((left, right) => left.join(":").localeCompare(right.join(":"))),
      [
        ["ask_delivery_question", "suspended", "blocked:get_delivery_options"],
        ["ask_trust_question", "completed", "completed"],
        ["search_products", "completed", "completed"],
        ["search_products", "completed", "completed"],
      ],
    );
    assert.equal(goals.find((goal) => goal.goal_type === "ask_delivery_question")?.last_message_event_id, second.message.id);
    const toolRuns = await db.query<{ tool_name: string; status: string; dependencies_json: string }>(
      "SELECT tool_name, status, dependencies_json FROM conversation_tool_runs WHERE decision_id = $1 ORDER BY created_at ASC, id ASC",
      [decision.id],
    );
    assert.equal(toolRuns.length, 5);
    assert.equal(toolRuns.find((run) => run.tool_name === "get_delivery_options")?.status, "blocked");
    assert.deepEqual(JSON.parse(toolRuns.find((run) => run.tool_name === "get_delivery_options")?.dependencies_json ?? "[]"), ["get_product_details", "check_inventory"]);
  });
});

test("native catalog cart stages address and quote until its one-time action is confirmed", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444400", roles: ["merchant_owner"] });
    const pickup = await createAddress(db, { userId: owner.id, recipientName: "Neo Shoes", phoneNumber: owner.phoneNumber, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Neo Shoes", category: "fashion", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Neo Shoes", slug: "neo-shoes", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Black Leather Loafer", category: "fashion", images: ["https://shopwithneo.com/loafer.webp"], basePrice: 4_500_000 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "LOAFER-BLK-42", name: "Black / 42", attributes: { color: "black", size: "42" }, price: 4_500_000, initialStock: 2 });
    await publishProduct(db, product.id);
    const now = new Date().toISOString();
    await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'catalog-1', $2, 'fingerprint', 'synced', $3, $4, $5)`,
      [variant.id, variant.sku, now, now, now]);

    const planner: ConversationPlanner = {
      name: "native-cart-regression",
      plan(input) {
        return input.messageType === "order" || /sent the cart/i.test(input.body ?? "")
          ? testPlan({ intent: "unknown", roleContext: "buyer", needsClarification: true, clarificationQuestion: "Please clarify what you mean by catalog order." })
          : testPlan({ intent: "buyer_discovery", roleContext: "buyer" });
      },
    };
    const ingest = (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify(event);
      return ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: planner,
        metaCatalogId: "catalog-1",
        addressFlowId: "flow-address",
        logisticsProvider: mockLogisticsProvider,
        appUrl: "https://shopwithneo.com",
      });
    };

    const search = await ingest({ eventId: "native-search", providerMessageId: "native-search", fromPhoneNumber: "+2348022222299", messageType: "text", body: "Black leather loafers size 42" });
    const searchPayload = search.outboundMessage?.rawPayload as { interactive?: { type?: string } };
    const searchEvents = await messageEventsForSession(db, search.session.id);
    assert.equal(searchPayload.interactive?.type, "product_list");
    assert.equal(searchEvents.some((event) => event.direction === "outbound" && event.messageType === "image" && event.mediaUrl === "https://shopwithneo.com/loafer.webp"), true);

    const cart = await ingest({
      eventId: "native-cart", providerMessageId: "native-cart", fromPhoneNumber: "+2348022222299", messageType: "order", body: "catalog order",
      catalogOrder: { catalogId: "catalog-1", items: [{ retailerId: variant.sku, quantity: 2 }] },
    });
    const cartPayload = cart.outboundMessage?.rawPayload as { interactive?: { type?: string; flowId?: string } };
    assert.equal(cart.session.state, "buyer_order_address_pending");
    assert.equal(cartPayload.interactive?.type, "flow");
    assert.equal(cartPayload.interactive?.flowId, "flow-address");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);

    const staged = await ingest({
      eventId: "native-address", providerMessageId: "native-address", fromPhoneNumber: "+2348022222299", messageType: "interactive", body: "flow completed",
      flowResponse: { flow_type: "address", recipient_name: "Ada Nwosu", line1: "1 Admiralty Way", city: "Lekki", state: "Lagos", landmark: "Near the mall" },
    });
    const action = await db.queryOne<{ id: string; payload_digest: string; status: string }>("SELECT id, payload_digest, status FROM pending_actions");
    assert.ok(action);
    assert.equal(staged.session.state, "buyer_order_confirmation_pending");
    assert.equal(staged.order, undefined);
    assert.equal(staged.payment, undefined);
    assert.equal(action.status, "awaiting_confirmation");
    assert.match(staged.outboundMessage?.body ?? "", /2 × Black Leather Loafer/);
    assert.match(staged.outboundMessage?.body ?? "", /Standard delivery/);
    assert.match(staged.outboundMessage?.body ?? "", /Total: NGN 92,500\.00/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM addresses"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);

    const generic = await ingest({ eventId: "native-generic-confirm", providerMessageId: "native-generic-confirm", fromPhoneNumber: "+2348022222299", messageType: "text", body: "yes" });
    assert.equal(generic.session.state, "buyer_order_confirmation_pending");
    assert.match(generic.outboundMessage?.body ?? "", /free-form reply cannot place an order/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);

    const confirmationId = `confirm_order:${action.id}:${action.payload_digest}`;
    const completed = await ingest({ eventId: "native-confirm", providerMessageId: "native-confirm", fromPhoneNumber: "+2348022222299", messageType: "interactive", body: confirmationId });
    assert.equal(completed.session.state, "buyer_order_payment_pending");
    assert.equal(completed.order?.items[0]?.quantity, 2);
    assert.ok(completed.order?.deliveryAddressId);
    assert.ok(completed.payment?.providerReference);
    assert.equal(completed.order?.deliveryFee, 2_500_00);
    assert.ok(completed.order?.cartId);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM carts WHERE id = $1", [completed.order?.cartId]))?.status, "converted");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM whatsapp_flow_submissions WHERE flow_type = 'address' AND status = 'staged_pending_confirmation'"))?.count, 1);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM pending_actions WHERE id = $1", [action.id]))?.status, "completed");
    const completedDecision = await db.queryOne<{ required_tools_json: string; tool_results_json: string }>(
      "SELECT required_tools_json, tool_results_json FROM conversation_decisions WHERE message_event_id = $1",
      [completed.message.id],
    );
    assert.ok(completedDecision);
    assert.deepEqual(JSON.parse(completedDecision.required_tools_json), ["create_order", "initiate_payment"]);
    const completedTools = JSON.parse(completedDecision.tool_results_json) as { executed: string[]; missing: string[]; results: Array<{ tool: string; status: string }> };
    assert.deepEqual(completedTools.missing, []);
    assert.ok(completedTools.executed.includes("get_delivery_options"));
    assert.ok(completedTools.executed.includes("create_order"));
    assert.ok(completedTools.executed.includes("initiate_payment"));
    assert.equal(completedTools.results.find((result) => result.tool === "create_order")?.status, "executed");
    assert.equal(completedTools.results.find((result) => result.tool === "initiate_payment")?.status, "executed");

    const replay = await ingest({ eventId: "native-confirm-replay", providerMessageId: "native-confirm-replay", fromPhoneNumber: "+2348022222299", messageType: "interactive", body: confirmationId });
    assert.equal(replay.order, undefined);
    assert.equal(replay.payment, undefined);
    assert.match(replay.outboundMessage?.body ?? "", /already been used|no longer available/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 1);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 1);
    const replayDecision = await db.queryOne<{ tool_results_json: string }>("SELECT tool_results_json FROM conversation_decisions WHERE message_event_id = $1", [replay.message.id]);
    assert.ok(replayDecision);
    assert.deepEqual((JSON.parse(replayDecision.tool_results_json) as { missing: string[] }).missing, ["create_order", "initiate_payment"]);
  });
});

test("buyer cancellation requires the bound command and releases unpaid stock exactly once", async () => {
  await withWhatsAppDb(async (db) => {
    const fixture = await stageNativeCheckout(db);
    const created = await fixture.ingest({ eventId: "remedy-create", providerMessageId: "remedy-create", fromPhoneNumber: fixture.buyerPhone, messageType: "interactive", body: fixture.confirmationId });
    assert.ok(created.order);

    const staged = await fixture.ingest({ eventId: "remedy-cancel-stage", providerMessageId: "remedy-cancel-stage", fromPhoneNumber: fixture.buyerPhone, messageType: "text", body: `Cancel order ${created.order.orderNumber}` });
    const action = await db.queryOne<{ id: string; payload_digest: string; status: string }>("SELECT id, payload_digest, status FROM pending_actions WHERE action_type = 'cancel_order'");
    assert.ok(action);
    assert.equal(staged.session.state, "order_remedy_confirmation_pending");
    assert.equal((await getOrder(db, created.order.id)).status, "payment_pending");
    assert.match(staged.outboundMessage?.body ?? "", /cannot cancel a captured payment/i);

    const generic = await fixture.ingest({ eventId: "remedy-cancel-generic", providerMessageId: "remedy-cancel-generic", fromPhoneNumber: fixture.buyerPhone, messageType: "text", body: "yes" });
    assert.equal(generic.session.state, "order_remedy_confirmation_pending");
    assert.equal((await getOrder(db, created.order.id)).status, "payment_pending");

    const confirmationId = `confirm_cancel_order:${action.id}:${action.payload_digest}`;
    const cancelled = await fixture.ingest({ eventId: "remedy-cancel-confirm", providerMessageId: "remedy-cancel-confirm", fromPhoneNumber: fixture.buyerPhone, messageType: "interactive", body: confirmationId });
    assert.equal(cancelled.session.state, "buyer_order_cancelled");
    assert.equal(cancelled.order?.status, "cancelled");
    assert.match(cancelled.outboundMessage?.body ?? "", /no refund was initiated/i);
    assert.equal((await getProductVariant(db, fixture.variant.id)).reservedQuantity, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger WHERE product_variant_id = $1 AND type = 'order_cancelled'", [fixture.variant.id]))?.count, 1);

    const replay = await fixture.ingest({ eventId: "remedy-cancel-replay", providerMessageId: "remedy-cancel-replay", fromPhoneNumber: fixture.buyerPhone, messageType: "interactive", body: confirmationId });
    assert.equal(replay.order, undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM inventory_ledger WHERE product_variant_id = $1 AND type = 'order_cancelled'", [fixture.variant.id]))?.count, 1);
  });
});

test("buyer refund confirmation holds the order without changing payment or calling a provider", async () => {
  await withWhatsAppDb(async (db) => {
    const fixture = await stageNativeCheckout(db);
    const created = await fixture.ingest({ eventId: "refund-create", providerMessageId: "refund-create", fromPhoneNumber: fixture.buyerPhone, messageType: "interactive", body: fixture.confirmationId });
    assert.ok(created.order && created.payment);
    const now = new Date().toISOString();
    await db.execute("UPDATE payments SET status = 'confirmed', confirmed_at = $1, updated_at = $2 WHERE id = $3", [now, now, created.payment.id]);
    await db.execute("UPDATE orders SET status = 'paid', updated_at = $1 WHERE id = $2", [now, created.order.id]);

    const staged = await fixture.ingest({ eventId: "refund-stage", providerMessageId: "refund-stage", fromPhoneNumber: fixture.buyerPhone, messageType: "text", body: `Refund order ${created.order.orderNumber}` });
    const action = await db.queryOne<{ id: string; payload_digest: string }>("SELECT id, payload_digest FROM pending_actions WHERE action_type = 'request_refund'");
    assert.ok(action);
    assert.equal(staged.session.state, "order_remedy_confirmation_pending");
    assert.match(staged.outboundMessage?.body ?? "", /does not send money or call the payment provider/i);
    assert.equal((await getOrder(db, created.order.id)).status, "paid");

    const confirmed = await fixture.ingest({
      eventId: "refund-confirm",
      providerMessageId: "refund-confirm",
      fromPhoneNumber: fixture.buyerPhone,
      messageType: "interactive",
      body: `confirm_refund_request:${action.id}:${action.payload_digest}`,
    });
    assert.equal(confirmed.session.state, "buyer_refund_requested");
    assert.equal(confirmed.order?.status, "refund_requested");
    assert.equal((await paymentForOrder(db, created.order.id))?.status, "confirmed");
    assert.match(confirmed.outboundMessage?.body ?? "", /no provider refund or money movement has been initiated/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_commands WHERE command_type LIKE '%refund%'"))?.count, 0);
  });
});

test("native catalogue carts create one confirmed same-shop multi-item order and payment", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444410", roles: ["merchant_owner"] });
    const pickup = await createAddress(db, { userId: owner.id, recipientName: "Neo Travel Store", phoneNumber: owner.phoneNumber, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Neo Travel Store", category: "fashion", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup.id, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Neo Travel Store", slug: "neo-travel-store", status: "active" });
    const products = [];
    for (const [title, sku, price] of [["Travel Bag Large", "TRAVEL-BAG-L", 5_000_000], ["Travel Bag Small", "TRAVEL-BAG-S", 3_000_000]] as const) {
      const product = await createProduct(db, { storeId: store.id, title, category: "fashion", basePrice: price });
      const variant = await createProductVariant(db, { productId: product.id, sku, name: "Default", price, initialStock: 5 });
      await publishProduct(db, product.id);
      products.push({ product, variant });
    }
    const now = new Date().toISOString();
    for (const { variant } of products) {
      await db.execute(
        `INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at)
         VALUES ($1, 'catalog-multi', $2, $3, 'synced', $4, $5, $6)`,
        [variant.id, variant.sku, `fingerprint-${variant.sku}`, now, now, now],
      );
    }
    const phone = "+2348022222210";
    const ingest = (event: Record<string, unknown>) => {
      const rawBody = JSON.stringify(event);
      return ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer" }),
        metaCatalogId: "catalog-multi",
        addressFlowId: "flow-address",
        logisticsProvider: mockLogisticsProvider,
      });
    };
    await ingest({ eventId: "multi-search", providerMessageId: "multi-search", fromPhoneNumber: phone, messageType: "text", body: "travel bags" });
    const response = await ingest({
      eventId: "multi-cart",
      providerMessageId: "multi-cart",
      fromPhoneNumber: phone,
      messageType: "order",
      body: "catalog order",
      catalogOrder: {
        catalogId: "catalog-multi",
        items: [
          { retailerId: products[0]!.variant.sku, quantity: 2 },
          { retailerId: products[1]!.variant.sku, quantity: 1 },
        ],
      },
    });

    const cart = await db.queryOne<{ id: string; version: number; subtotal: number; status: string }>("SELECT id, version, subtotal, status FROM carts");
    assert.ok(cart);
    const items = await db.query<{ product_variant_id: string; quantity: number }>("SELECT product_variant_id, quantity FROM cart_items WHERE cart_id = $1 ORDER BY product_variant_id", [cart.id]);
    const commerceState = (response.session.metadata as { commerceState?: { buyer: { cart: Array<{ variantId?: string; quantity: number }> } } }).commerceState;
    assert.equal(response.session.state, "buyer_order_address_pending");
    assert.doesNotMatch(response.outboundMessage?.body ?? "", /clarify what you mean by/i);
    assert.match(response.outboundMessage?.body ?? "", /3 units across 2 products/i);
    assert.match(response.outboundMessage?.body ?? "", /add the delivery address/i);
    assert.equal(cart.version, 1);
    assert.equal(cart.subtotal, 13_000_000);
    assert.equal(cart.status, "active");
    assert.deepEqual(items.map((item) => item.quantity).sort(), [1, 2]);
    assert.deepEqual(commerceState?.buyer.cart.map((item) => item.quantity).sort(), [1, 2]);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM pending_actions"))?.count, 0);

    const followup = await ingest({ eventId: "multi-cart-followup", providerMessageId: "multi-cart-followup", fromPhoneNumber: phone, messageType: "text", body: "I just sent the cart" });
    assert.equal(followup.session.state, "buyer_order_address_pending");
    assert.match(followup.outboundMessage?.body ?? "", /received your cart: 3 units across 2 products/i);
    assert.doesNotMatch(followup.outboundMessage?.body ?? "", /what product should I look for|clarify what you mean/i);

    const staged = await ingest({
      eventId: "multi-address",
      providerMessageId: "multi-address",
      fromPhoneNumber: phone,
      messageType: "interactive",
      body: "flow completed",
      flowResponse: { flow_type: "address", recipient_name: "Ada Buyer", line1: "1 Buyer Street", city: "Lekki", state: "Lagos" },
    });
    const action = await db.queryOne<{ id: string; payload_digest: string; canonical_payload_json: string }>("SELECT id, payload_digest, canonical_payload_json FROM pending_actions WHERE status = 'awaiting_confirmation'");
    assert.ok(action);
    const payload = JSON.parse(action.canonical_payload_json) as { items: Array<{ productVariantId: string; quantity: number }>; subtotal: number; total: number };
    assert.equal(staged.session.state, "buyer_order_confirmation_pending");
    assert.equal(payload.items.length, 2);
    assert.deepEqual(payload.items.map((item) => item.quantity).sort(), [1, 2]);
    assert.equal(payload.subtotal, 13_000_000);
    assert.equal(payload.total, 13_250_000);
    assert.match(staged.outboundMessage?.body ?? "", /2 × Travel Bag Large/);
    assert.match(staged.outboundMessage?.body ?? "", /1 × Travel Bag Small/);

    const completed = await ingest({
      eventId: "multi-confirm",
      providerMessageId: "multi-confirm",
      fromPhoneNumber: phone,
      messageType: "interactive",
      body: `confirm_order:${action.id}:${action.payload_digest}`,
    });
    assert.equal(completed.session.state, "buyer_order_payment_pending");
    assert.equal(completed.order?.items.length, 2);
    assert.deepEqual(completed.order?.items.map((item) => item.quantity).sort(), [1, 2]);
    assert.equal(completed.order?.subtotal, 13_000_000);
    assert.equal(completed.order?.total, 13_250_000);
    assert.equal(completed.payment?.amount, 13_250_000);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM carts WHERE id = $1", [cart.id]))?.status, "converted");
    for (const { variant } of products) assert.ok((await getProductVariant(db, variant.id)).reservedQuantity > 0);
  });
});

test("address submission omits confirmation when a current delivery quote is unavailable", async () => {
  await withWhatsAppDb(async (db) => {
    const fixture = await stageNativeCheckout(db, { withPickup: false, logisticsProvider: undefined });
    assert.equal(fixture.staged.session.state, "buyer_delivery_quote_unavailable");
    assert.equal(fixture.staged.order, undefined);
    assert.equal(fixture.staged.payment, undefined);
    assert.match(fixture.staged.outboundMessage?.body ?? "", /current courier quote is unavailable/i);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM pending_actions"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM addresses"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  });
});

test("price or stock changes invalidate confirmation and generate a new summary", async () => {
  await withWhatsAppDb(async (db) => {
    const fixture = await stageNativeCheckout(db);
    assert.ok(fixture.action);
    await db.execute("UPDATE product_variants SET price = $1, quantity_available = $2, updated_at = $3 WHERE id = $4", [5_000_000, 4, "2026-07-14T12:00:00.000Z", fixture.variant.id]);

    const refreshed = await fixture.ingest({ eventId: "changed-commerce-confirm", providerMessageId: "changed-commerce-confirm", fromPhoneNumber: fixture.buyerPhone, messageType: "interactive", body: fixture.confirmationId });
    const actions = await db.query<{ id: string; status: string }>("SELECT id, status FROM pending_actions ORDER BY created_at, id");
    assert.equal(refreshed.session.state, "buyer_order_reconfirmation_required");
    assert.equal(refreshed.order, undefined);
    assert.equal(refreshed.payment, undefined);
    assert.deepEqual(actions.map((action) => action.status), ["invalidated", "awaiting_confirmation"]);
    assert.match(refreshed.outboundMessage?.body ?? "", /changed/i);
    assert.match(refreshed.outboundMessage?.body ?? "", /NGN 102,500\.00/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  });
});

test("a changed buyer-owned cart invalidates its pending checkout before any write", async () => {
  await withWhatsAppDb(async (db) => {
    const fixture = await stageNativeCheckout(db);
    assert.ok(fixture.action);
    const buyer = await findUserByPhoneNumber(db, fixture.buyerPhone);
    assert.ok(buyer);
    await replaceActiveBuyerCart(db, {
      buyerId: buyer.id,
      merchantId: fixture.merchant.id,
      items: [{ productVariantId: fixture.variant.id, quantity: 1 }],
    });

    const response = await fixture.ingest({
      eventId: "changed-cart-confirm",
      providerMessageId: "changed-cart-confirm",
      fromPhoneNumber: fixture.buyerPhone,
      messageType: "interactive",
      body: fixture.confirmationId,
    });

    assert.equal(response.order, undefined);
    assert.equal(response.payment, undefined);
    assert.match(response.outboundMessage?.body ?? "", /cart changed/i);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM pending_actions WHERE id = $1", [fixture.action.id]))?.status, "invalidated");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
  });
});

test("delivery quote changes invalidate confirmation and generate a new summary", async () => {
  await withWhatsAppDb(async (db) => {
    let quoteCalls = 0;
    const changingQuoteProvider: LogisticsProvider = {
      ...mockLogisticsProvider,
      quoteShipment(request) {
        quoteCalls += 1;
        return { providerReference: `quote-${quoteCalls}`, fee: quoteCalls === 1 ? 250_000 : 350_000, currency: request.currency, promisedDeliveryWindow: "2-4 business days" };
      },
    };
    const fixture = await stageNativeCheckout(db, { logisticsProvider: changingQuoteProvider });
    const refreshed = await fixture.ingest({ eventId: "changed-quote-confirm", providerMessageId: "changed-quote-confirm", fromPhoneNumber: fixture.buyerPhone, messageType: "interactive", body: fixture.confirmationId });

    assert.equal(quoteCalls, 2);
    assert.equal(refreshed.session.state, "buyer_order_reconfirmation_required");
    assert.match(refreshed.outboundMessage?.body ?? "", /NGN 93,500\.00/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  });
});

test("commerce write kill switch blocks a valid action without consuming it", async () => {
  await withWhatsAppDb(async (db) => {
    const fixture = await stageNativeCheckout(db, { automatedCommerceWritesEnabled: false });
    const blocked = await fixture.ingest({ eventId: "kill-switch-confirm", providerMessageId: "kill-switch-confirm", fromPhoneNumber: fixture.buyerPhone, messageType: "interactive", body: fixture.confirmationId });

    assert.equal(blocked.session.state, "buyer_commerce_writes_paused");
    assert.match(blocked.outboundMessage?.body ?? "", /safety switch/i);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM pending_actions WHERE id = $1", [fixture.action!.id]))?.status, "awaiting_confirmation");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
  });
});

test("catalogue product enquiries preserve the selected SKU and require selection when context is missing", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444401", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Kano Shoes", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Kano Shoes", slug: "kano-shoes-context", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Kano Burgundy Children's School Shoes", category: "fashion", images: ["/assets/school-shoes.webp"], basePrice: 2_325_000 });
    const variant = await createProductVariant(db, { productId: product.id, sku: "KANO-BURG-34", name: "Burgundy / 34", attributes: { color: "burgundy", size: "34" }, price: 2_325_000, initialStock: 8 });
    await publishProduct(db, product.id);
    const now = new Date().toISOString();
    await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'catalog-context', $2, 'fingerprint', 'synced', $3, $4, $5)`,
      [variant.id, variant.sku, now, now, now]);

    const phoneNumber = "+2348022222298";
    const ingest = (id: string, body: string, referredProduct?: { catalogId: string; retailerId: string }, needsClarification = false) => {
      const rawBody = JSON.stringify({ eventId: id, providerMessageId: id, fromPhoneNumber: phoneNumber, messageType: "text", body, referredProduct });
      return ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer", needsClarification, clarificationQuestion: "Which product do you mean?" }),
        metaCatalogId: "catalog-context",
        appUrl: "https://shopwithneo.com",
      });
    };

    await ingest("context-search", "children's school shoes");
    const missingSelection = await ingest("context-missing-selection", "Size 34", undefined, true);
    assert.equal(missingSelection.session.state, "buyer_selection_required");
    assert.match(missingSelection.outboundMessage?.body ?? "", /select the exact product/i);

    const selected = await ingest("context-selected", "I want five of this", { catalogId: "catalog-context", retailerId: variant.sku }, true);
    assert.equal(selected.session.state, "buyer_product_selected");
    assert.equal(selected.selectedRecommendation?.variantId, variant.id);
    assert.equal(selected.outboundMessage?.messageType, "image");
    assert.equal(selected.outboundMessage?.mediaUrl, "https://shopwithneo.com/assets/school-shoes.webp");
    assert.match(selected.outboundMessage?.body ?? "", /add it to your cart/i);

    const delivery = await ingest("context-delivery", "Delivered to Asokoro", undefined, true);
    assert.equal(delivery.session.state, "buyer_product_selected");
    assert.equal(delivery.selectedRecommendation?.variantId, variant.id);
    assert.match(delivery.outboundMessage?.body ?? "", /delivery details after the cart arrives/i);
  });
});

test("fallback recommendation selection collects quantity and delivery before creating an order", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444402", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Office Shoes", category: "fashion", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Office Shoes", slug: "office-shoes-checkout", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "Black Corporate Shoe", category: "fashion", images: ["/assets/corporate-shoe.webp"], basePrice: 30_000_00 });
    await createProductVariant(db, { productId: product.id, sku: "CORP-BLK-45-CHECKOUT", name: "Black / 45", attributes: { color: "black", size: "45" }, price: 30_000_00, initialStock: 5 });
    await publishProduct(db, product.id);
    const phoneNumber = "+2348022222297";

    await ingestMockWhatsApp(db, "fallback-checkout-search", "black corporate shoe size 45", phoneNumber, {
      intent: "buyer_discovery",
      roleContext: "buyer",
      appUrl: "https://shopwithneo.com",
    });
    const selected = await ingestMockWhatsApp(db, "fallback-checkout-select", "1", phoneNumber, {
      intent: "buyer_discovery",
      roleContext: "buyer",
      selectionIndex: 1,
      appUrl: "https://shopwithneo.com",
    });

    assert.equal(selected.session.state, "buyer_checkout_details_pending");
    assert.equal(selected.order, undefined);
    assert.equal(selected.payment, undefined);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.match(selected.outboundMessage?.body ?? "", /quantity and add the delivery address/i);
    assert.match(JSON.stringify(selected.outboundMessage?.rawPayload), /office-shoes-checkout\/products\/.+\/checkout/);
  });
});

test("native Meta catalogue recommendations exclude cross-category substring matches", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444410", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Neo Market", category: "general", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Neo Market", slug: "neo-market-relevance", status: "active" });
    const now = new Date().toISOString();

    const addCatalogProduct = async (title: string, category: string, sku: string, price: number) => {
      const product = await createProduct(db, { storeId: store.id, title, category, basePrice: price });
      const variant = await createProductVariant(db, { productId: product.id, sku, name: "Default", price, initialStock: 5 });
      await publishProduct(db, product.id);
      await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'catalog-relevance', $2, 'fingerprint', 'synced', $3, $4, $5)`,
        [variant.id, variant.sku, now, now, now]);
      return variant;
    };

    const nurture = await addCatalogProduct("Nurture White Newborn Clothing Set", "fashion", "CLOTH-1", 22_000_00);
    const earbuds = await addCatalogProduct("VoltHub Forest Green Wireless Earbuds", "gadgets", "EARBUD-1", 22_500_00);
    const babyHaven = await addCatalogProduct("Baby Haven White Newborn Clothing Set", "fashion", "CLOTH-2", 23_250_00);
    const rawBody = JSON.stringify({
      eventId: "native-relevance-search",
      providerMessageId: "native-relevance-search",
      fromPhoneNumber: "+2348022222288",
      messageType: "text",
      body: "Is there a cloth I can buy on neo for less than 40k?",
    });
    const search = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer" }),
      metaCatalogId: "catalog-relevance",
      appUrl: "https://shopwithneo.com",
    });
    const payload = search.outboundMessage?.rawPayload as { interactive?: { type?: string; sections?: { productRetailerIds?: string[] }[] } };

    assert.deepEqual(search.recommendations?.map((recommendation) => recommendation.title), [
      "Nurture White Newborn Clothing Set",
      "Baby Haven White Newborn Clothing Set",
    ]);
    assert.equal(payload.interactive?.type, "product_list");
    assert.deepEqual(payload.interactive?.sections?.[0]?.productRetailerIds, [nurture.sku, babyHaven.sku]);
    assert.doesNotMatch(JSON.stringify(payload), new RegExp(earbuds.sku));
  });
});

test("Nigerian price shorthand survives planning and constrains native catalogue results", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444411", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Kitchen Market", category: "home", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Kitchen Market", slug: "kitchen-market-price-range", status: "active" });
    const now = new Date().toISOString();

    const addCatalogProduct = async (title: string, sku: string, price: number) => {
      const product = await createProduct(db, { storeId: store.id, title, category: "home", basePrice: price });
      const variant = await createProductVariant(db, { productId: product.id, sku, name: "Default", price, initialStock: 5 });
      await publishProduct(db, product.id);
      await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'catalog-price-range', $2, $3, 'synced', $4, $5, $6)`,
        [variant.id, variant.sku, `fingerprint-${sku}`, now, now, now]);
      return variant;
    };

    await addCatalogProduct("Budget Air Fryer", "AIR-28000", 28_000_00);
    const inRange = await addCatalogProduct("Compact Air Fryer", "AIR-35000", 35_000_00);
    await addCatalogProduct("Premium Air Fryer", "AIR-45000", 45_000_00);
    const planner: ConversationPlanner = {
      name: "price-range-regression-planner",
      plan() {
        return {
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.98,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: false,
          clarificationQuestion: "",
          language: "en-NG",
          reason: "The buyer requested an air fryer.",
          intents: [{ type: "search_products", confidence: 0.98 }],
          extractedEntities: { productQuery: "air fryer" },
          proposedStateChanges: [],
          requiredTools: ["search_products"],
          missingInformation: [],
          requiresConfirmation: false,
          confirmationProvided: false,
          responsePlan: "Show only matching in-stock air fryers within the buyer's budget.",
        };
      },
    };
    const rawBody = JSON.stringify({
      eventId: "native-price-range-search",
      providerMessageId: "native-price-range-search",
      fromPhoneNumber: "+2348022222289",
      messageType: "text",
      body: "Is there an air fryer between 30k to 40k?",
    });
    const search = await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: planner,
      metaCatalogId: "catalog-price-range",
      appUrl: "https://shopwithneo.com",
    });
    const payload = search.outboundMessage?.rawPayload as { interactive?: { type?: string; sections?: { productRetailerIds?: string[] }[] } };
    const commerceState = (search.session.metadata as { commerceState?: { buyer: { minimumPriceNaira?: number; maximumPriceNaira?: number } } }).commerceState;
    const decision = await db.queryOne<{ entities_json: string; tool_results_json: string }>(
      "SELECT entities_json, tool_results_json FROM conversation_decisions WHERE message_event_id = $1",
      [search.message.id],
    );
    const entities = JSON.parse(decision?.entities_json ?? "{}") as { minimumPriceNaira?: number; maximumPriceNaira?: number };
    const toolResults = JSON.parse(decision?.tool_results_json ?? "{}") as { results?: Array<{ tool: string; result?: { query?: string } }> };

    assert.deepEqual(search.recommendations?.map((recommendation) => recommendation.title), ["Compact Air Fryer"]);
    assert.equal(payload.interactive?.type, "product_list");
    assert.deepEqual(payload.interactive?.sections?.[0]?.productRetailerIds, [inRange.sku]);
    assert.equal(commerceState?.buyer.minimumPriceNaira, 30_000);
    assert.equal(commerceState?.buyer.maximumPriceNaira, 40_000);
    assert.equal(entities.minimumPriceNaira, 30_000);
    assert.equal(entities.maximumPriceNaira, 40_000);
    assert.match(toolResults.results?.find((result) => result.tool === "search_products")?.result?.query ?? "", /air fryer between ₦30,000 and ₦40,000/i);

    const unavailableBody = JSON.stringify({
      eventId: "native-price-range-unavailable",
      providerMessageId: "native-price-range-unavailable",
      fromPhoneNumber: "+2348022222289",
      messageType: "text",
      body: "How about an air fryer between 50k and 60k?",
    });
    const unavailable = await ingestWhatsAppWebhook(db, {
      rawBody: unavailableBody,
      signature: createMockWhatsAppSignature(unavailableBody),
      conversationPlanner: planner,
      metaCatalogId: "catalog-price-range",
      appUrl: "https://shopwithneo.com",
    });

    assert.equal(unavailable.session.state, "buyer_discovery_no_results");
    assert.equal(unavailable.recommendations?.length, 0);
    assert.match(unavailable.outboundMessage?.body ?? "", /couldn't find an in-stock match.*between ₦50,000 and ₦60,000.*from any Neo seller/i);
    assert.equal(unavailable.outboundMessage?.messageType, "text");
    assert.equal((unavailable.outboundMessage?.rawPayload as { interactive?: unknown } | undefined)?.interactive, undefined);
  });
});

test("an unavailable branded request never presents a partial-word product as in stock", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444499", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Home Store", category: "home", whatsappNumber: owner.phoneNumber, status: "active" });
    const store = await createStore(db, { merchantId: merchant.id, name: "Home Store", slug: "home-store-fitbit-regression", status: "active" });
    for (const [index, title] of ["Compact Air Fryer", "Digital Air Fryer", "Large Air Fryer"].entries()) {
      const price = 35_000_00 + index * 100_00;
      const product = await createProduct(db, { storeId: store.id, title, category: "home", basePrice: price });
      const variant = await createProductVariant(db, { productId: product.id, sku: `AIR-FRYER-${index}`, name: "Default", price, initialStock: 5 });
      await publishProduct(db, product.id);
      const now = new Date().toISOString();
      await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'fitbit-regression', $2, $3, 'synced', $4, $5, $6)`,
        [variant.id, variant.sku, `fingerprint-${index}`, now, now, now]);
    }
    const phone = "+2348022222399";
    const ingest = (id: string, body: string) => {
      const rawBody = JSON.stringify({ eventId: id, providerMessageId: id, fromPhoneNumber: phone, messageType: "text", body });
      return ingestWhatsAppWebhook(db, {
        rawBody,
        signature: createMockWhatsAppSignature(rawBody),
        conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer" }),
        metaCatalogId: "fitbit-regression",
      });
    };

    const first = await ingest("fitbit-missing", "Fitbit air");
    assert.equal(first.session.state, "buyer_discovery_no_results");
    assert.equal(first.recommendations?.length, 0);
    assert.match(first.outboundMessage?.body ?? "", /couldn't find an in-stock match for “Fitbit air” from any Neo seller/i);
    assert.doesNotMatch(first.outboundMessage?.body ?? "", /I found 3 in-stock options/i);
    assert.equal(first.outboundMessage?.messageType, "text");
    assert.equal((first.outboundMessage?.rawPayload as { interactive?: unknown } | undefined)?.interactive, undefined);

    const correction = await ingest("fitbit-correction", "I asked for a Fitbit air, you're showing me air fryers");
    assert.equal(correction.session.state, "buyer_discovery_no_results");
    assert.equal(correction.recommendations?.length, 0);
    assert.match(correction.outboundMessage?.body ?? "", /couldn't find an in-stock match for “Fitbit air” from any Neo seller/i);

    const exactProductionPlan: ConversationPlanner = {
      name: "production-regression-planner",
      plan() {
        return {
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.87,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: true,
          clarificationQuestion: "Did you mean a Fitbit product or an air fryer?",
          language: "en-NG",
          reason: "Fitbit Air could refer to a Fitbit product or an air fryer.",
          intents: [{ type: "search_products", confidence: 0.87 }],
          extractedEntities: { productQuery: "Fitbit Air", requestedVariants: [] },
          proposedStateChanges: [],
          requiredTools: [],
          missingInformation: ["Whether the user means a Fitbit product or an air fryer"],
          requiresConfirmation: false,
          confirmationProvided: false,
          responsePlan: "Ask whether the user means a Fitbit product or an air fryer before searching.",
        };
      },
    };
    const followUp = await ingestMockWhatsApp(db, "fitbit-literal-follow-up", "Okay, how about fitbit air?", phone, {
      conversationPlanner: exactProductionPlan,
    });
    const decision = await db.queryOne<{ required_tools_json: string; missing_information_json: string; tool_results_json: string }>(
      "SELECT required_tools_json, missing_information_json, tool_results_json FROM conversation_decisions WHERE message_event_id = $1",
      [followUp.message.id],
    );

    assert.equal(followUp.session.state, "buyer_discovery_no_results");
    assert.equal(followUp.recommendations?.length, 0);
    assert.match(followUp.outboundMessage?.body ?? "", /couldn't find an in-stock match for “Fitbit Air” from any Neo seller/i);
    assert.doesNotMatch(followUp.outboundMessage?.body ?? "", /air fryer|did you mean/i);
    assert.deepEqual(JSON.parse(decision?.required_tools_json ?? "[]"), ["search_products"]);
    assert.deepEqual(JSON.parse(decision?.missing_information_json ?? "[]"), []);
    assert.deepEqual((JSON.parse(decision?.tool_results_json ?? "{}") as { executed?: string[] }).executed, ["search_products"]);
  });
});

test("planner can ask for more information before buyer search", async () => {
  await withWhatsAppDb(async (db) => {
    const result = await ingestMockWhatsApp(db, "wa-event-buyer-clarify-1", "I need it", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "Wetin item and budget and delivery or pickup you want?",
    });

    assert.equal(result.session.currentIntent, "buyer_discovery");
    assert.equal(result.session.state, "buyer_discovery_clarification");
    assert.equal(result.recommendations, undefined);
    assert.equal(result.order, undefined);
    assert.equal(result.payment, undefined);
    assert.equal(result.outboundMessage?.body, "What product should I look for?");
    assert.equal(result.outboundMessage?.messageType, "text");
    assert.equal((result.outboundMessage?.rawPayload as { interactive?: unknown } | undefined)?.interactive, undefined);
    assert.doesNotMatch(result.outboundMessage?.body ?? "", /budget|pickup|delivery|wetin/i);
  });
});

test("low-confidence structured decisions preserve commerce state and ask a targeted clarification", async () => {
  await withWhatsAppDb(async (db) => {
    const planner: ConversationPlanner = {
      name: "low-confidence-test-llm",
      plan() {
        return {
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.4,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: false,
          clarificationQuestion: "Should I look for a brown shoe or add a brown item?",
          language: "en-NG",
          reason: "the requested change is ambiguous",
          intents: [{ type: "search_products", confidence: 0.4 }],
          extractedEntities: { productQuery: "brown shoe", colour: "brown" },
          proposedStateChanges: [{ operation: "set", path: "buyer.colour", value: "brown" }],
          requiredTools: ["search_products"],
          missingInformation: ["Whether brown replaces the current product or is a second item."],
          requiresConfirmation: false,
          responsePlan: "Ask whether to replace or add.",
        };
      },
    };
    const result = await ingestMockWhatsApp(db, "wa-event-low-confidence-1", "Maybe the brown one too", "+2348022222291", { conversationPlanner: planner });
    const state = (result.session.metadata as { commerceState?: { buyer: { productQuery?: string; colour?: string }; unresolvedQuestions: string[] } }).commerceState;
    const decision = await db.queryOne<Record<string, string>>("SELECT failure_flags_json, previous_state_json, next_state_json FROM conversation_decisions WHERE message_event_id = $1", [result.message.id]);
    assert.ok(decision);

    assert.equal(result.session.state, "buyer_discovery_clarification");
    assert.equal(result.outboundMessage?.body, "Should I look for a brown shoe or add a brown item?");
    assert.equal(result.recommendations, undefined);
    assert.equal(result.order, undefined);
    assert.equal(state?.buyer.productQuery, undefined);
    assert.equal(state?.buyer.colour, undefined);
    assert.ok(state?.unresolvedQuestions.some((item) => /replaces the current product/i.test(item)));
    assert.ok((JSON.parse(decision.failure_flags_json) as string[]).includes("low_confidence"));
    assert.deepEqual(
      (JSON.parse(decision.next_state_json) as { buyer: unknown }).buyer,
      (JSON.parse(decision.previous_state_json) as { buyer: unknown }).buyer,
    );
    const reviewCases = await pendingConversationReviewCases(db);
    assert.equal(reviewCases.length, 1);
    assert.equal(reviewCases[0]?.message, "Maybe the brown one too");
    assert.ok(reviewCases[0]?.failureLabels.includes("low_confidence"));
    assert.ok((await conversationFailureClusters(db)).some((cluster) => cluster.category === "low_confidence" && cluster.count === 1));

    const reviewed = await reviewPendingConversations(db, {
      provider: "test-reviewer",
      model: "test-model",
      async review() {
        return {
          understoodUser: false,
          preservedState: true,
          usedCorrectTools: true,
          unsupportedClaims: false,
          advancedTransaction: false,
          requestedUnnecessaryInformation: false,
          confirmationHandled: true,
          firstFailurePoint: "The intent was ambiguous.",
          failureLabels: ["low_confidence"],
          suggestedTestCase: { name: "ambiguous brown item change" },
          proposedPromptChange: "Clarify replacement versus addition.",
        };
      },
    });
    assert.equal(reviewed.reviewed, 1);
    assert.equal((await pendingConversationReviewCases(db)).length, 0);
    assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM conversation_quality_reviews LIMIT 1"))?.status, "pending");
  });
});

test("broad shopping requests open the native WhatsApp category list", async () => {
  await withWhatsAppDb(async (db) => {
    const result = await ingestMockWhatsApp(db, "wa-event-buyer-browse-1", "What can I buy?", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: false,
      clarificationQuestion: "",
    });
    const interactive = (result.outboundMessage?.rawPayload as { interactive?: { type?: string; buttonText?: string; sections?: { rows?: unknown[] }[] } } | undefined)?.interactive;

    assert.equal(result.session.state, "buyer_discovery_clarification");
    assert.equal(result.outboundMessage?.messageType, "interactive");
    assert.equal(interactive?.type, "list");
    assert.equal(interactive?.buttonText, "Browse categories");
    assert.equal(interactive?.sections?.[0]?.rows?.length, 6);
  });
});

test("misspelled broad shopping and suggestion follow-ups stay in contextual discovery", async () => {
  await withWhatsAppDb(async (db) => {
    const phoneNumber = "+2348022222277";
    const contextualPlanner: ConversationPlanner = {
      name: "contextual-test-llm",
      plan() {
        return testPlan({
          intent: "buyer_discovery",
          roleContext: "buyer",
          needsClarification: true,
          clarificationQuestion: "What kind of product would you like me to suggest?",
        });
      },
    };

    const misspelled = await ingestMockWhatsApp(db, "wa-event-contextual-browse-1", "What pther thing can I buy?", phoneNumber, {
      conversationPlanner: contextualPlanner,
    });
    const suggestion = await ingestMockWhatsApp(db, "wa-event-contextual-browse-2", "Suggest.", phoneNumber, {
      conversationPlanner: contextualPlanner,
    });

    for (const result of [misspelled, suggestion]) {
      const interactive = result.outboundMessage?.rawPayload as { interactive?: { type?: string; buttonText?: string } } | undefined;
      assert.equal(result.session.currentIntent, "buyer_discovery");
      assert.equal(result.session.state, "buyer_discovery_clarification");
      assert.equal(result.recommendations, undefined);
      assert.equal(result.outboundMessage?.body, "What kind of product would you like me to suggest?");
      assert.equal(interactive?.interactive?.type, "list");
      assert.equal(interactive?.interactive?.buttonText, "Browse categories");
      assert.doesNotMatch(result.outboundMessage?.body ?? "", /couldn't find an in-stock match/i);
    }
  });
});

test("in-stock catalogue grounding advances a specific follow-up when the planner over-clarifies", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444420", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Grounded Gadgets",
      category: "gadgets",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    const store = await createStore(db, { merchantId: merchant.id, name: "Grounded Gadgets", slug: "grounded-gadgets", status: "active" });
    const product = await createProduct(db, { storeId: store.id, title: "20,000mAh USB-C Power Bank", category: "gadgets", basePrice: 25_000_00 });
    await createProductVariant(db, { productId: product.id, sku: "GROUND-POWER-1", name: "Default", price: 25_000_00, initialStock: 5 });
    await publishProduct(db, product.id);

    const result = await ingestMockWhatsApp(db, "wa-event-grounded-follow-up-1", "Suggest a power bank", "+2348022222278", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What kind of product would you like me to suggest?",
    });

    assert.equal(result.session.state, "buyer_discovery_results");
    assert.deepEqual(result.recommendations?.map((recommendation) => recommendation.title), ["20,000mAh USB-C Power Bank"]);
    assert.notEqual(result.outboundMessage?.body, "What kind of product would you like me to suggest?");
  });
});

test("a concrete buyer clarification answer advances instead of repeating the same question", async () => {
  await withWhatsAppDb(async (db) => {
    await ingestMockWhatsApp(db, "wa-event-buyer-loop-1", "I need it", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What product should I look for?",
    });
    const result = await ingestMockWhatsApp(db, "wa-event-buyer-loop-2", "Shoes", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: false,
    });

    assert.equal(result.session.state, "buyer_discovery_no_results");
    assert.match(result.outboundMessage?.body ?? "", /couldn't find an in-stock match/i);
    assert.notEqual(result.outboundMessage?.body, "What product should I look for?");
  });
});

test("moderate-confidence product language reaches the real catalogue path instead of a prompt loop", async () => {
  await withWhatsAppDb(async (db) => {
    const owner = await createUser(db, { phoneNumber: "+2348044444490", roles: ["merchant_owner"] });
    const merchant = await createMerchant(db, {
      ownerUserId: owner.id,
      businessName: "Sound House",
      category: "gadgets",
      whatsappNumber: owner.phoneNumber,
      status: "active",
    });
    const store = await createStore(db, { merchantId: merchant.id, name: "Sound House", slug: "sound-house", status: "active" });
    const product = await createProduct(db, {
      storeId: store.id,
      title: "Harman Kardon Onyx Studio 8 Speaker",
      category: "speakers",
      basePrice: 185_000_00,
    });
    await createProductVariant(db, { productId: product.id, sku: "ONYX-STUDIO-8", name: "Black", price: 185_000_00, initialStock: 3 });
    await publishProduct(db, product.id);

    const planner: ConversationPlanner = {
      name: "moderate-confidence-product-planner",
      plan(input) {
        const correctedQuery = input.body === "Oynx speker" ? "Onyx speaker" : input.body ?? "";
        return {
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.78,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: false,
          clarificationQuestion: "",
          language: "en-NG",
          reason: "the buyer named a product",
          intents: [{ type: "search_products", confidence: 0.78 }],
          extractedEntities: { productQuery: correctedQuery },
          proposedStateChanges: [{ operation: "set", path: "buyer.productQuery", value: correctedQuery }],
          requiredTools: ["search_products"],
          missingInformation: [],
          requiresConfirmation: false,
          responsePlan: "Search the catalogue for the named speaker.",
        };
      },
    };

    await ingestMockWhatsApp(db, "wa-event-onyx-loop-1", "Shop products", "+2348022222290", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What would you like to buy?",
    });
    const exact = await ingestMockWhatsApp(db, "wa-event-onyx-loop-2", "Onyx speaker", "+2348022222290", { conversationPlanner: planner });

    assert.equal(exact.session.state, "buyer_discovery_results");
    assert.deepEqual(exact.recommendations?.map((item) => item.title), ["Harman Kardon Onyx Studio 8 Speaker"]);
    assert.doesNotMatch(exact.outboundMessage?.body ?? "", /what product should i look for|what would you like to buy/i);

    await ingestMockWhatsApp(db, "wa-event-onyx-typo-1", "Shop products", "+2348022222292", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What would you like to buy?",
    });
    const corrected = await ingestMockWhatsApp(db, "wa-event-onyx-typo-2", "Oynx speker", "+2348022222292", { conversationPlanner: planner });

    assert.equal(corrected.session.state, "buyer_discovery_results");
    assert.deepEqual(corrected.recommendations?.map((item) => item.title), ["Harman Kardon Onyx Studio 8 Speaker"]);
    assert.doesNotMatch(corrected.outboundMessage?.body ?? "", /what product should i look for|what would you like to buy/i);
  });
});

test("an uncertain product correction asks one targeted question", async () => {
  await withWhatsAppDb(async (db) => {
    const result = await ingestMockWhatsApp(db, "wa-event-uncertain-product-1", "I think it is Onyx or Onix speaker", "+2348022222293", {
      conversationPlanner: {
        name: "uncertain-product-planner",
        plan() {
          return {
            intent: "buyer_discovery",
            roleContext: "buyer",
            confidence: 0.48,
            replyMode: "text",
            action: "none",
            selectionIndex: 0,
            needsClarification: true,
            clarificationQuestion: "Did you mean an Onyx speaker or a different speaker brand?",
            language: "en-NG",
            reason: "the brand is uncertain",
            intents: [{ type: "search_products", confidence: 0.48 }],
            extractedEntities: {},
            proposedStateChanges: [],
            requiredTools: [],
            missingInformation: ["Which speaker brand the buyer means."],
            requiresConfirmation: false,
            responsePlan: "Ask one targeted brand question.",
          };
        },
      },
    });

    assert.equal(result.session.state, "buyer_discovery_clarification");
    assert.equal(result.outboundMessage?.body, "Did you mean an Onyx speaker or a different speaker brand?");
  });
});

test("an explicit seller request interrupts buyer clarification", async () => {
  await withWhatsAppDb(async (db) => {
    await ingestMockWhatsApp(db, "wa-event-switch-seller-1", "I'm buying", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What would you like to buy?",
    });
    const result = await ingestMockWhatsApp(db, "wa-event-switch-seller-2", "I said I'm looking to open a shop", "+2348022222222", {
      intent: "seller_registration",
      roleContext: "seller",
    });

    assert.equal(result.session.currentIntent, "seller_registration");
    assert.equal(result.session.roleContext, "seller");
    assert.equal(result.session.state, "seller_workspace_ready");
    assert.match(result.outboundMessage?.body ?? "", /first product/i);
    assert.doesNotMatch(result.outboundMessage?.body ?? "", /register|business name|nin|bvn/i);
  });
});

test("an explicit buyer request interrupts incomplete seller registration", async () => {
  await withWhatsAppDb(async (db) => {
    await ingestMockWhatsApp(db, "wa-event-switch-buyer-1", "I want to register as a seller", "+2348022222222", {
      intent: "seller_registration",
      roleContext: "seller",
    });
    const result = await ingestMockWhatsApp(db, "wa-event-switch-buyer-2", "Actually find me black shoes under ₦40,000", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
    });

    assert.equal(result.session.currentIntent, "buyer_discovery");
    assert.equal(result.session.roleContext, "buyer");
    assert.equal(result.session.state, "buyer_discovery_no_results");
    assert.match(result.outboundMessage?.body ?? "", /couldn't find an in-stock match/i);
  });
});

test("a safe concise planner clarification is used instead of canned copy", async () => {
  await withWhatsAppDb(async (db) => {
    const result = await ingestMockWhatsApp(db, "wa-event-dynamic-clarification-1", "I want to buy something for work", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What kind of work item would you like to buy?",
    });

    assert.equal(result.session.state, "buyer_discovery_clarification");
    assert.equal(result.outboundMessage?.body, "What kind of work item would you like to buy?");
  });
});

test("an unrelated request receives a concise commerce redirect", async () => {
  await withWhatsAppDb(async (db) => {
    const result = await ingestMockWhatsApp(db, "wa-event-unrelated-1", "Who won the football match?", "+2348022222222", {
      intent: "unknown",
      roleContext: "unknown",
      needsClarification: true,
      clarificationQuestion: "Would you like help buying a product or setting up your shop?",
    });

    assert.equal(result.session.currentIntent, "unknown");
    assert.equal(result.session.state, "clarification_needed");
    assert.equal(result.outboundMessage?.body, "Would you like help buying a product or setting up your shop?");
  });
});

test("capability questions return a concise overview and reset clarification state", async () => {
  await withWhatsAppDb(async (db) => {
    await ingestMockWhatsApp(db, "wa-event-help-reset-1", "I need it", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What product should I look for?",
    });
    const result = await ingestMockWhatsApp(db, "wa-event-help-reset-2", "What do you offer?", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What product should I look for?",
    });

    assert.equal(result.session.currentIntent, "unknown");
    assert.equal(result.session.state, "identified");
    assert.equal(result.outboundMessage?.body, "Hi! I’m Neo. I can help you find and buy products, sell through your shop, or track an order. What would you like to do?");
  });
});

test("varied capability questions never join the overview to a repetitive planner reply", async () => {
  const messages = [
    "What can you do?",
    "What exactly does Neo do?",
    "Can you explain what Neo does?",
    "How can Neo help me?",
    "What are you for?",
    "Tell me what you can help with",
    "Why should I use Neo?",
    "What is Neo?",
    "Who are you?",
    "I do not understand what this does",
    "How does this work?",
    "What can this number help me with?",
    "Is this for buying or selling?",
    "What services do you provide?",
    "Could you briefly explain your purpose?",
    "I am confused, what am I supposed to do here?",
    "helo neo wat can u do",
    "abeg wetin this thing dey do",
    "what exactly can i use this chat for",
    "before i start, tell me what you handle",
    "Please explain Neo to me",
    "I just got this number, what is it for?",
    "What does this WhatsApp assistant handle?",
    "What help is available here?",
    "Can this help buyers?",
    "Can this help sellers?",
    "Is Neo a shop?",
    "Is Neo for business owners?",
    "What happens in this chat?",
    "Give me the short version of what Neo does",
    "How am I meant to use Neo?",
    "What sort of things can I ask here?",
    "Before we continue, what do you actually do?",
    "What is the point of Neo?",
    "Can you tell me how Neo works?",
    "I am new here, explain this",
    "What can this assistant handle?",
    "Does Neo help with shopping?",
    "Does Neo help me sell?",
    "Explain what I can do on this number",
    "I don't get this chat, what is it for?",
    "What can I use Neo for?",
    "Tell me about Neo",
    "What is this service?",
    "How do people use Neo?",
    "What are Neo's main functions?",
    "Can you introduce yourself?",
    "What kind of assistant are you?",
    "What does this bot do?",
    "What do you handle?",
  ];

  for (const [index, body] of messages.entries()) {
    await withWhatsAppDb(async (db) => {
      const result = await ingestMockWhatsApp(db, `wa-event-capability-${index}`, body, "+2348022222222", {
        intent: "unknown",
        roleContext: "unknown",
        needsClarification: true,
        clarificationQuestion: "Sure—what do you want to buy or are you trying to start selling?",
      });

      assert.equal(result.outboundMessage?.body, "Hi! I’m Neo. I can help you find and buy products, sell through your shop, or track an order. What would you like to do?");
      assert.equal((result.outboundMessage?.body?.match(/\?/g) ?? []).length, 1);
    });
  }
});

test("specific commerce requests are not mistaken for general capability questions", async () => {
  const messages = [
    "Can you help me find black shoes?",
    "What can you do about finding a red dress?",
    "How can Neo help me find a power bank?",
    "Tell me what you can help with for rice delivery",
    "What services do you provide for buying an office chair?",
    "What can this chat help me buy under ₦20,000?",
    "Who are you buying this handbag from?",
    "How does this work for a group buy on an air fryer?",
    "Can this help buyers find size 42 loafers?",
    "Does Neo help with shopping for school bags?",
    "What does this bot do with my shoe request?",
    "What do you handle for grocery delivery?",
    "Hello Neo, find me a phone charger",
    "Hi Neo\nI need to purchase female heels",
    "Before we continue, find me baby clothes",
    "Explain what I can buy on this number",
  ];

  for (const [index, body] of messages.entries()) {
    await withWhatsAppDb(async (db) => {
      const result = await ingestMockWhatsApp(db, `wa-event-specific-help-${index}`, body, "+2348022222222", {
        intent: "buyer_discovery",
        roleContext: "buyer",
        needsClarification: false,
      });

      assert.equal(result.session.currentIntent, "buyer_discovery");
      assert.equal(result.session.state, "buyer_discovery_no_results");
      assert.notEqual(result.outboundMessage?.body, "Hi! I’m Neo. I can help you find and buy products, sell through your shop, or track an order. What would you like to do?");
    });
  }
});

test("the reported shoe conversation does not repeat clarification after a concrete request", async () => {
  await withWhatsAppDb(async (db) => {
    const phone = "+2348022222222";
    const greeting = await ingestMockWhatsApp(db, "wa-event-shoe-report-1", "Hi Neo", phone, {
      intent: "unknown",
      roleContext: "unknown",
      needsClarification: true,
      clarificationQuestion: "Are you buying or selling?",
    });
    const shoes = await ingestMockWhatsApp(db, "wa-event-shoe-report-2", "I need to get a shoe of size 44", phone, {
      intent: "buyer_discovery",
      roleContext: "buyer",
    });
    const brand = await ingestMockWhatsApp(db, "wa-event-shoe-report-3", "Nike", phone, {
      intent: "buyer_discovery",
      roleContext: "buyer",
    });
    const vague = await ingestMockWhatsApp(db, "wa-event-shoe-report-4", "Suggest for me", phone, {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "What kind of product would you like me to suggest?",
    });
    const concrete = await ingestMockWhatsApp(db, "wa-event-shoe-report-5", "Suggest a shoe product for me", phone, {
      intent: "buyer_discovery",
      roleContext: "buyer",
    });

    assert.equal(greeting.outboundMessage?.body, "Hi! I’m Neo. I can help you find and buy products, sell through your shop, or track an order. What would you like to do?");
    for (const result of [shoes, brand, concrete]) {
      assert.equal(result.session.state, "buyer_discovery_no_results");
      assert.match(result.outboundMessage?.body ?? "", /couldn't find an in-stock match/i);
      assert.notEqual(result.outboundMessage?.body, "What product should I look for?");
    }
    assert.equal(vague.session.state, "buyer_discovery_clarification");
    assert.equal(vague.outboundMessage?.body, "What kind of product would you like me to suggest?");
  });
});

test("buyer recommendation selection never creates an order or payment", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-discovery-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    const published = await ingestMockWhatsApp(db, "wa-event-discovery-product-2", "publish");
    assert.ok(published.product);
    await db.execute("UPDATE products SET images_json = $1 WHERE id = $2", [JSON.stringify(["/assets/lagos-glow-wig.webp"]), published.product.id]);
    const corporateShoe = await createProduct(db, {
      storeId: published.product.storeId,
      title: "Black Corporate Shoe",
      category: "fashion",
      images: ["/assets/black-corporate-shoe.webp"],
      basePrice: 30_000_00,
    });
    await createProductVariant(db, { productId: corporateShoe.id, sku: "CORP-BLK-45", name: "Black / 45", attributes: { color: "black", size: "45" }, price: 30_000_00, initialStock: 3 });
    await publishProduct(db, corporateShoe.id);

    const search = await ingestMockWhatsApp(db, "wa-event-buyer-discovery-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer", appUrl: "https://shopwithneo.com" });
    const selectionPlanner: ConversationPlanner = {
      name: "test-llm",
      plan(input) {
        assert.equal(input.body, "The first one looks good. How do I pay?");
        return {
          intent: "buyer_discovery",
          roleContext: "buyer",
          confidence: 0.96,
          replyMode: "button",
          action: "none",
          selectionIndex: 1,
          needsClarification: false,
          clarificationQuestion: "",
          language: "en-NG",
          reason: "buyer selected the first recommendation and asked for payment",
        };
      },
    };
    const selected = await ingestMockWhatsApp(db, "wa-event-buyer-discovery-2", "The first one looks good. How do I pay?", "+2348022222222", { conversationPlanner: selectionPlanner });
    const metadata = selected.session.metadata as {
      buyerDiscovery?: {
        selectedProductId?: string;
        selectedVariantId?: string;
      };
    };
    const variant = await getProductVariant(db, published.variant?.id ?? "");

    assert.equal(search.session.roleContext, "buyer");
    assert.equal(search.session.currentIntent, "buyer_discovery");
    assert.equal(search.session.state, "buyer_discovery_results");
    assert.equal(search.recommendations?.length, 1);
    assert.equal(search.outboundMessage?.body, "I found 1 in-stock option. Tap below to compare and choose.");
    assert.equal(search.outboundMessage?.messageType, "interactive");
    assert.equal((search.outboundMessage?.rawPayload as { interactive?: { type?: string } } | undefined)?.interactive?.type, "list");
    assert.match(JSON.stringify(search.outboundMessage?.rawPayload), /Seller on Neo/);
    assert.doesNotMatch(JSON.stringify(search.outboundMessage?.rawPayload), /WhatsApp Shop \d{4}/);
    assert.equal(selected.session.state, "buyer_checkout_details_pending");
    assert.equal(selected.selectedRecommendation?.productId, published.product?.id);
    assert.equal(selected.order, undefined);
    assert.equal(selected.payment, undefined);
    assert.equal(variant.reservedQuantity, 0);
    assert.equal(variant.availableForSale, 5);
    assert.equal(metadata.buyerDiscovery?.selectedProductId, published.product?.id);
    assert.equal(metadata.buyerDiscovery?.selectedVariantId, published.variant?.id);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM payments"))?.count, 0);
    assert.match(selected.outboundMessage?.body ?? "", /before any order is created/i);

    const picture = await ingestMockWhatsApp(db, "wa-event-buyer-discovery-picture", "Can I get the picture of my order?", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      needsClarification: true,
      clarificationQuestion: "Which product do you mean?",
      appUrl: "https://shopwithneo.com",
    });
    assert.equal(picture.session.state, "buyer_product_selected");
    assert.equal(picture.outboundMessage?.messageType, "image");
    assert.equal(picture.outboundMessage?.mediaUrl, "https://shopwithneo.com/assets/lagos-glow-wig.webp");

    const newSearch = await ingestMockWhatsApp(db, "wa-event-buyer-discovery-new-search", "Can I get a corporate shoe, size 45 in black?", "+2348022222222", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      appUrl: "https://shopwithneo.com",
    });
    assert.equal(newSearch.session.state, "buyer_discovery_results");
    assert.deepEqual(newSearch.recommendations?.map((recommendation) => recommendation.title), ["Black Corporate Shoe"]);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM orders"))?.count, 0);
  });
});

test("buyer can discover an active group deal through WhatsApp", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-group-product-1", "Add product: 6 litre air fryer ₦78,000, 10 available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    const published = await ingestMockWhatsApp(db, "wa-event-group-product-2", "publish");
    assert.ok(published.merchant && published.variant);
    await db.execute("UPDATE merchants SET status = 'active', verification_status = 'verified' WHERE id = $1", [published.merchant.id]);
    await db.execute("UPDATE stores SET status = 'active' WHERE merchant_id = $1", [published.merchant.id]);
    await createGroupDeal(db, {
      actor: { actorType: "user", actorId: published.merchant.ownerUserId },
      merchantId: published.merchant.id,
      productVariantId: published.variant.id,
      threshold: 10,
      discountedPrice: 64_500_00,
      deadlineAt: "2099-07-12T20:00:00.000Z",
      code: "AIRFRY10",
      title: "6L Digital Air Fryer — Black",
    });

    const result = await ingestMockWhatsApp(
      db,
      "wa-event-group-search-1",
      "Is there a group buy on a 6-litre air fryer from any verified seller? I'm in Abuja.",
      "+2348022222222",
      { intent: "buyer_discovery", roleContext: "buyer", appUrl: "https://shopwithneo.com" },
    );

    assert.equal(result.session.state, "buyer_discovery_group_deal");
    assert.match(result.outboundMessage?.body ?? "", /group price NGN 64,500\.00/i);
    assert.match(result.outboundMessage?.body ?? "", /✓ Seller on Neo/);
    assert.doesNotMatch(result.outboundMessage?.body ?? "", /WhatsApp Shop 1111/);
    assert.match(JSON.stringify(result.outboundMessage?.rawPayload), /AIRFRY10/);
  });
});

test("buyer can leave a verified review after tracking a delivered order", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-review-product-1", "Add product: ergonomic mesh chair ₦90,000, 5 available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-review-product-2", "publish");
    const search = await ingestMockWhatsApp(db, "wa-event-review-search-1", "Find an ergonomic mesh chair", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    assert.ok(ordered.order);
    const actor = { actorType: "system" as const, actorId: "review-test" };
    for (const status of ["paid", "accepted", "preparing", "ready_for_dispatch", "dispatched", "in_transit", "delivered"] as const) {
      await transitionOrderStatus(db, ordered.order.id, status, actor);
    }

    const tracked = await ingestMockWhatsApp(db, "wa-event-review-track-1", `Track order ${ordered.order.orderNumber}`, "+2348022222222", {
      intent: "order_tracking",
      roleContext: "buyer",
    });
    assert.equal(tracked.session.state, "order_tracking_shared");
    const reviewed = await ingestMockWhatsApp(db, "wa-event-review-rate-1", "5 stars. Comfortable chair and delivery was on time.", "+2348022222222", {
      intent: "order_tracking",
      roleContext: "buyer",
    });

    assert.equal(reviewed.session.state, "order_review_recorded");
    assert.equal((await reviewForOrder(db, ordered.order.id))?.rating, 5);
    assert.match(reviewed.outboundMessage?.body ?? "", /5-star verified review/i);
  });
});

test("buyer can track their WhatsApp order with a secure order link", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-tracking-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-tracking-product-2", "publish");

    const search = await ingestMockWhatsApp(db, "wa-event-tracking-search-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    const order = await getOrder(db, ordered.order?.id ?? "");
    const payment = await paymentForOrder(db, order.id);

    const tracking = await ingestMockWhatsApp(db, "wa-event-tracking-status-1", "Track my order", "+2348022222222", {
      intent: "order_tracking",
      roleContext: "buyer",
      appUrl: "https://neo.example",
    });
    const challengeCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_order_auth_challenges WHERE order_id = $1", [order.id]))?.count ?? 0;

    assert.equal(tracking.session.currentIntent, "order_tracking");
    assert.equal(tracking.session.state, "order_tracking_shared");
    assert.equal(tracking.order?.id, order.id);
    assert.equal(tracking.payment?.id, payment?.id);
    assert.match(tracking.outboundMessage?.body ?? "", new RegExp(order.orderNumber));
    assert.match(tracking.outboundMessage?.body ?? "", /Order: Payment Pending/);
    assert.match(tracking.outboundMessage?.body ?? "", /Payment: Pending/);
    assert.match(tracking.outboundMessage?.body ?? "", /Shipment: Not dispatched yet/);
    assert.equal(tracking.outboundMessage?.messageType, "interactive");
    assert.match(JSON.stringify(tracking.outboundMessage?.rawPayload), new RegExp(`https://neo\\.example/orders/${order.orderNumber}/verify\\?token=`));
    assert.equal(challengeCount, 1);
    const decision = await db.queryOne<{ required_tools_json: string; tool_results_json: string }>(
      "SELECT required_tools_json, tool_results_json FROM conversation_decisions WHERE message_event_id = $1",
      [tracking.message.id],
    );
    assert.ok(decision);
    assert.deepEqual(JSON.parse(decision.required_tools_json), ["get_order_status"]);
    const tools = JSON.parse(decision.tool_results_json) as { executed: string[]; missing: string[]; results: Array<{ tool: string; status: string; result?: { orderId?: string } }> };
    assert.deepEqual(tools.executed, ["get_order_status"]);
    assert.deepEqual(tools.missing, []);
    assert.equal(tools.results[0]?.result?.orderId, order.id);
  });
});

test("order tracking does not reveal order details to a different WhatsApp phone", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-tracking-private-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-tracking-private-product-2", "publish");

    const search = await ingestMockWhatsApp(db, "wa-event-tracking-private-search-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    const order = await getOrder(db, ordered.order?.id ?? "");

    const tracking = await ingestMockWhatsApp(db, "wa-event-tracking-private-status-1", `Track ${order.orderNumber}`, "+2348033333333", {
      intent: "order_tracking",
      roleContext: "buyer",
      appUrl: "https://neo.example",
    });
    const challengeCount = (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM buyer_order_auth_challenges WHERE order_id = $1", [order.id]))?.count ?? 0;

    assert.equal(tracking.session.currentIntent, "order_tracking");
    assert.equal(tracking.session.state, "order_tracking_needs_reference");
    assert.equal(tracking.order, undefined);
    assert.equal(tracking.payment, undefined);
    assert.match(tracking.outboundMessage?.body ?? "", /could not open that order/i);
    assert.doesNotMatch(tracking.outboundMessage?.body ?? "", /Payment:/);
    assert.doesNotMatch(tracking.outboundMessage?.body ?? "", /verify\?token=/);
    assert.equal(challengeCount, 0);
    const decision = await db.queryOne<{ tool_results_json: string }>("SELECT tool_results_json FROM conversation_decisions WHERE message_event_id = $1", [tracking.message.id]);
    assert.ok(decision);
    const tools = JSON.parse(decision.tool_results_json) as { missing: string[]; results: Array<{ tool: string; status: string; blocker?: string; result?: unknown }> };
    assert.deepEqual(tools.missing, ["get_order_status"]);
    assert.equal(tools.results[0]?.blocker, "order_not_found_or_not_owned");
    assert.equal(tools.results[0]?.result, undefined);
  });
});

test("confirmed mock payment webhook sends WhatsApp confirmation", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-payment-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-payment-product-2", "publish");

    const search = await ingestMockWhatsApp(db, "wa-event-payment-search-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    const payment = ordered.payment ?? await paymentForOrder(db, ordered.order?.id ?? "");
    assert.ok(payment);
    const beforeEvents = await messageEventsForSession(db, ordered.session.id);

    const confirmed = await processWhatsAppPaymentWebhook(db, {
      payload: {
        eventId: "pay-wa-confirm-1",
        providerReference: payment.providerReference,
        status: "confirmed",
        payerName: "Ada Buyer",
        confirmedAt: "2026-07-04T12:00:00.000Z",
      },
    });
    const afterEvents = await messageEventsForSession(db, ordered.session.id);
    const updatedSession = await getChatSession(db, ordered.session.id);
    const updatedMetadata = updatedSession.metadata as { buyerDiscovery?: { step?: string; orderId?: string; paymentId?: string } };

    assert.equal(confirmed.duplicate, false);
    assert.equal(confirmed.payment.status, "confirmed");
    assert.equal(confirmed.order.status, "paid");
    assert.match(confirmed.outboundMessage?.body ?? "", /Payment confirmed/);
    assert.match(confirmed.outboundMessage?.body ?? "", new RegExp(confirmed.order.orderNumber));
    assert.equal(afterEvents.length, beforeEvents.length + 1);
    assert.equal(afterEvents.at(-1)?.direction, "outbound");
    assert.equal(updatedSession.state, "buyer_order_paid");
    assert.equal(updatedMetadata.buyerDiscovery?.step, "paid");
    assert.equal(updatedMetadata.buyerDiscovery?.orderId, confirmed.order.id);
    assert.equal(updatedMetadata.buyerDiscovery?.paymentId, confirmed.payment.id);

    const duplicate = await processWhatsAppPaymentWebhook(db, {
      payload: {
        eventId: "pay-wa-confirm-1",
        providerReference: payment.providerReference,
        status: "confirmed",
        payerName: "Ada Buyer",
      },
    });

    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.outboundMessage, undefined);
    assert.equal((await messageEventsForSession(db, ordered.session.id)).length, afterEvents.length);
  });
});

test("duplicate payment webhook retries missing WhatsApp confirmations", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-payment-retry-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-payment-retry-product-2", "publish");

    const search = await ingestMockWhatsApp(db, "wa-event-payment-retry-search-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    const payment = ordered.payment ?? await paymentForOrder(db, ordered.order?.id ?? "");
    assert.ok(payment);
    const payload = {
      eventId: "pay-wa-confirm-retry",
      providerReference: payment.providerReference,
      status: "confirmed",
      payerName: "Ada Buyer",
      confirmedAt: "2026-07-04T12:00:00.000Z",
    };
    const failingProvider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      name: "failing",
      sendMessage() {
        throw new Error("WhatsApp send failed");
      },
    };
    const beforeMessages = await messageCount(db);

    await assert.rejects(() => processWhatsAppPaymentWebhook(db, { payload, whatsappProvider: failingProvider }), /WhatsApp send failed/);

    assert.equal((await paymentForOrder(db, ordered.order?.id ?? ""))?.status, "confirmed");
    assert.equal((await getOrder(db, ordered.order?.id ?? "")).status, "paid");
    assert.equal(await messageCount(db), beforeMessages);

    const retry = await processWhatsAppPaymentWebhook(db, { payload });

    assert.equal(retry.duplicate, true);
    assert.match(retry.outboundMessage?.body ?? "", /Payment confirmed/);
    assert.match(retry.sellerOutboundMessage?.body ?? "", /Prepare the order/);
    assert.equal(await messageCount(db), beforeMessages + 2);

    const afterSuccessfulRetry = await messageCount(db);
    const alreadySent = await processWhatsAppPaymentWebhook(db, { payload });

    assert.equal(alreadySent.duplicate, true);
    assert.equal(alreadySent.outboundMessage, undefined);
    assert.equal(alreadySent.sellerOutboundMessage, undefined);
    assert.equal(await messageCount(db), afterSuccessfulRetry);
  });
});

test("payment webhook retry does not resend confirmations already recorded before a later send failure", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-payment-partial-retry-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-payment-partial-retry-product-2", "publish");

    const search = await ingestMockWhatsApp(db, "wa-event-payment-partial-retry-search-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    const payment = ordered.payment ?? await paymentForOrder(db, ordered.order?.id ?? "");
    assert.ok(payment);
    const payload = {
      eventId: "pay-wa-confirm-partial-retry",
      providerReference: payment.providerReference,
      status: "confirmed",
      payerName: "Ada Buyer",
      confirmedAt: "2026-07-04T12:00:00.000Z",
    };
    let sendCount = 0;
    const partiallyFailingProvider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      name: "partial-failing",
      sendMessage(message) {
        sendCount += 1;

        if (sendCount === 2) {
          throw new Error("Seller WhatsApp send failed");
        }

        return {
          providerMessageId: `partial-failing-message-${sendCount}`,
          rawPayload: { message },
        };
      },
    };
    const beforeMessages = await messageCount(db);

    await assert.rejects(() => processWhatsAppPaymentWebhook(db, { payload, whatsappProvider: partiallyFailingProvider }), /Seller WhatsApp send failed/);

    assert.equal(await messageCount(db), beforeMessages + 1);

    const retry = await processWhatsAppPaymentWebhook(db, { payload });

    assert.equal(retry.duplicate, true);
    assert.equal(retry.outboundMessage, undefined);
    assert.match(retry.sellerOutboundMessage?.body ?? "", /Prepare the order/);
    assert.equal(await messageCount(db), beforeMessages + 2);
  });
});

test("seller can process paid orders through WhatsApp guided actions", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-seller-orders-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-seller-orders-product-2", "publish");

    const search = await ingestMockWhatsApp(db, "wa-event-seller-orders-search-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    const payment = ordered.payment ?? await paymentForOrder(db, ordered.order?.id ?? "");
    assert.ok(payment);

    const confirmed = await processWhatsAppPaymentWebhook(db, {
      payload: {
        eventId: "pay-wa-seller-orders-confirm-1",
        providerReference: payment.providerReference,
        status: "confirmed",
        payerName: "Ada Buyer",
        confirmedAt: "2026-07-04T12:00:00.000Z",
      },
    });
    assert.equal((await getOrder(db, confirmed.order.id)).status, "paid");

    const listed = await ingestMockWhatsApp(db, "wa-event-seller-orders-1", "What orders do I have today?", "+2348011111111", { intent: "seller_orders", roleContext: "seller" });
    const listRawPayload = listed.outboundMessage?.rawPayload as { interactive?: { type?: string } } | undefined;
    assert.equal(listed.session.roleContext, "seller");
    assert.equal(listed.session.currentIntent, "seller_orders");
    assert.equal(listed.session.state, "seller_orders_list");
    assert.equal(listed.outboundMessage?.messageType, "interactive");
    assert.equal(listRawPayload?.interactive?.type, "list");
    assert.match(JSON.stringify(listRawPayload?.interactive), new RegExp(confirmed.order.orderNumber));
    assert.match(JSON.stringify(listRawPayload?.interactive), /Confirm stock/);

    const selected = await ingestMockWhatsApp(db, "wa-event-seller-orders-2", "1");
    assert.equal(selected.session.state, "seller_orders_selected");
    assert.equal(selected.outboundMessage?.messageType, "interactive");
    assert.match(selected.outboundMessage?.body ?? "", new RegExp(confirmed.order.orderNumber));
    assert.match(selected.outboundMessage?.body ?? "", /Next action: Confirm stock/);

    const stockConfirmed = await ingestMockWhatsApp(db, "wa-event-seller-orders-3", "Confirm stock");
    assert.equal((await getOrder(db, confirmed.order.id)).status, "accepted");
    assert.equal(stockConfirmed.session.state, "seller_orders_selected");
    assert.match(stockConfirmed.outboundMessage?.body ?? "", /Stock confirmed done/);
    assert.match(stockConfirmed.outboundMessage?.body ?? "", /Next action: Mark preparing/);

    const preparing = await ingestMockWhatsApp(db, "wa-event-seller-orders-4", "Mark preparing");
    assert.equal((await getOrder(db, confirmed.order.id)).status, "preparing");
    assert.equal(preparing.session.state, "seller_orders_selected");
    assert.match(preparing.outboundMessage?.body ?? "", /Marked preparing done/);
    assert.match(preparing.outboundMessage?.body ?? "", /Next action: Mark ready/);

    const ready = await ingestMockWhatsApp(db, "wa-event-seller-orders-5", "Mark ready");
    assert.equal((await getOrder(db, confirmed.order.id)).status, "ready_for_dispatch");
    assert.equal(ready.session.state, "seller_orders_selected");
    assert.equal(ready.outboundMessage?.messageType, "interactive");
    assert.match(ready.outboundMessage?.body ?? "", /Marked ready done/);
    assert.match(ready.outboundMessage?.body ?? "", /merchant pickup address/);

    const seller = await findUserByPhoneNumber(db, "+2348011111111");
    assert.ok(seller);
    const pickup = await createAddress(db, { userId: seller.id, recipientName: "Lagos Glow", phoneNumber: seller.phoneNumber, line1: "1 Seller Street", city: "Ikeja", state: "Lagos" });
    await db.execute("UPDATE merchants SET pickup_address_id = $1 WHERE owner_user_id = $2", [pickup.id, seller.id]);

    const quoted = await ingestMockWhatsApp(db, "wa-event-seller-orders-6", "Request dispatch");
    assert.ok(await latestPendingShipmentQuote(db, confirmed.order.id));
    assert.equal(await shipmentForOrder(db, confirmed.order.id), undefined);
    assert.match(quoted.outboundMessage?.body ?? "", /Delivery quote:/);
    assert.match(quoted.outboundMessage?.body ?? "", /Next action: Confirm dispatch/);

    const dispatched = await ingestMockWhatsApp(db, "wa-event-seller-orders-7", "Confirm dispatch");
    assert.ok(await shipmentForOrder(db, confirmed.order.id));
    assert.match(dispatched.outboundMessage?.body ?? "", /Dispatch confirmed done/);
  });
});

test("seller can check payout ledger through WhatsApp", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-seller-payout-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-seller-payout-product-2", "publish");

    const search = await ingestMockWhatsApp(db, "wa-event-seller-payout-search-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    const payment = ordered.payment ?? await paymentForOrder(db, ordered.order?.id ?? "");
    assert.ok(payment);

    const confirmed = await processWhatsAppPaymentWebhook(db, {
      payload: {
        eventId: "pay-wa-seller-payout-confirm-1",
        providerReference: payment.providerReference,
        status: "confirmed",
        payerName: "Ada Buyer",
      },
    });
    const naturalPlanner: ConversationPlanner = {
      name: "test-llm",
      plan(input) {
        assert.equal(input.body, "Abeg how much una dey owe me for today?");
        return {
          intent: "seller_payouts",
          roleContext: "seller",
          confidence: 0.94,
          replyMode: "text",
          action: "none",
          selectionIndex: 0,
          needsClarification: false,
          clarificationQuestion: "",
          language: "en-NG",
          reason: "seller asks for current payout status",
        };
      },
    };
    const summary = await ingestMockWhatsApp(db, "wa-event-seller-payout-1", "Abeg how much una dey owe me for today?", "+2348011111111", {
      conversationPlanner: naturalPlanner,
      appUrl: "https://app.example.test",
    });

    assert.equal(summary.session.roleContext, "seller");
    assert.equal(summary.session.currentIntent, "seller_payouts");
    assert.equal(summary.session.state, "seller_payouts_summary");
    assert.equal(summary.outboundMessage?.messageType, "interactive");
    assert.match(summary.outboundMessage?.body ?? "", /Estimated net payout summary/);
    assert.match(summary.outboundMessage?.body ?? "", /Transfers are not enabled yet/);
    assert.match(summary.outboundMessage?.body ?? "", /Payout verification has not started/);
    assert.match(summary.outboundMessage?.body ?? "", /protected provider flow/);
    assert.match(JSON.stringify(summary.outboundMessage?.rawPayload), /seller\/payout-verification/);
  });
});

test("creator payout requests use the creator-scoped protected web entry without creating a merchant", async () => {
  await withWhatsAppDb(async (db) => {
    const user = await createUser(db, { phoneNumber: "+2348093334455", roles: ["creator"], name: "Creator User" });
    await createCreatorProfile(db, { actor: { actorType: "user", actorId: user.id }, displayName: "Creator Finds", handle: "creator-finds-wa", userId: user.id });
    const result = await ingestMockWhatsApp(db, "wa-event-creator-payout-1", "Set up my creator payouts", user.phoneNumber, { intent: "seller_payouts", roleContext: "seller", appUrl: "https://app.example.test" });
    assert.equal(result.session.state, "creator_payout_verification_required");
    assert.match(result.outboundMessage?.body ?? "", /creator-scoped protected page/i);
    assert.match(result.outboundMessage?.body ?? "", /never send BVN or NIN/i);
    assert.match(JSON.stringify(result.outboundMessage?.rawPayload), /creator\/payout-verification/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM merchants"))?.count, 0);
  });
});

test("seller can follow up with customers through WhatsApp", async () => {
  await withWhatsAppDb(async (db) => {
    await registerSeller(db);
    await ingestMockWhatsApp(db, "wa-event-seller-customers-product-1", "Add product: Lagos glow wig ₦18,500, 5 pieces available", "+2348011111111", { intent: "product_creation", roleContext: "seller" });
    await ingestMockWhatsApp(db, "wa-event-seller-customers-product-2", "publish");

    const search = await ingestMockWhatsApp(db, "wa-event-seller-customers-search-1", "Show me affordable wigs", "+2348022222222", { intent: "buyer_discovery", roleContext: "buyer" });
    const ordered = await createDownstreamOrderFixture(db, search.session);
    const order = await getOrder(db, ordered.order?.id ?? "");

    const listed = await ingestMockWhatsApp(db, "wa-event-seller-customers-1", "Please follow up with customers", "+2348011111111", { intent: "seller_customers", roleContext: "seller" });
    const listRawPayload = listed.outboundMessage?.rawPayload as { interactive?: { type?: string } } | undefined;

    assert.equal(listed.session.currentIntent, "seller_customers");
    assert.equal(listed.session.state, "seller_customers_list");
    assert.equal(listed.outboundMessage?.messageType, "interactive");
    assert.equal(listRawPayload?.interactive?.type, "list");
    assert.match(JSON.stringify(listRawPayload?.interactive), /\+2348022222222/);

    const selected = await ingestMockWhatsApp(db, "wa-event-seller-customers-2", "1");
    assert.equal(selected.session.state, "seller_customers_selected");
    assert.equal(selected.outboundMessage?.messageType, "interactive");
    assert.match(selected.outboundMessage?.body ?? "", /Unpaid: 1/);
    assert.match(JSON.stringify(selected.outboundMessage?.rawPayload), /payment_reminder/);

    const sent = await ingestMockWhatsApp(db, "wa-event-seller-customers-3", "payment_reminder");
    const buyerEvents = await messageEventsForSession(db, ordered.session.id);

    assert.equal(sent.session.state, "seller_customers_sent");
    assert.match(sent.outboundMessage?.body ?? "", /Sent payment nudge/);
    assert.equal(buyerEvents.at(-1)?.direction, "outbound");
    assert.match(buyerEvents.at(-1)?.body ?? "", new RegExp(order.orderNumber));
    assert.match(buyerEvents.at(-1)?.body ?? "", /still waiting for payment/);
  });
});

test("bounded-choice surfaces stay tappable while informational and typed replies stay text", async () => {
  await withWhatsAppDb(async (db) => {
    const productInput = await ingestMockWhatsApp(db, "wa-event-visual-product", "Add product", "+2348030000004", {
      intent: "product_creation",
      roleContext: "seller",
      appUrl: "https://neo.example",
    });
    const noStock = await ingestMockWhatsApp(db, "wa-event-visual-search", "Show me a submarine for sale", "+2348030000002", {
      intent: "buyer_discovery",
      roleContext: "buyer",
      appUrl: "https://neo.example",
    });
    const responses = [
      await ingestMockWhatsApp(db, "wa-event-visual-menu", "Hello", "+2348030000001", { appUrl: "https://neo.example" }),
      await ingestMockWhatsApp(db, "wa-event-visual-track", "Track order", "+2348030000003", {
        intent: "order_tracking",
        roleContext: "buyer",
        appUrl: "https://neo.example",
      }),
      await ingestMockWhatsApp(db, "wa-event-visual-orders", "View orders", "+2348030000005", {
        intent: "seller_orders",
        roleContext: "seller",
        appUrl: "https://neo.example",
      }),
      await ingestMockWhatsApp(db, "wa-event-visual-payouts", "View payouts", "+2348030000006", {
        intent: "seller_payouts",
        roleContext: "seller",
        appUrl: "https://neo.example",
      }),
      await ingestMockWhatsApp(db, "wa-event-visual-customers", "Show my customers", "+2348030000007", {
        intent: "seller_customers",
        roleContext: "seller",
        appUrl: "https://neo.example",
      }),
      await ingestMockWhatsApp(db, "wa-event-visual-privacy", "Delete my Neo data", "+2348030000008", {
        intent: "privacy_request",
        roleContext: "buyer",
        appUrl: "https://neo.example",
      }),
    ];

    for (const response of responses) {
      assert.equal(response.outboundMessage?.messageType, "interactive");
      assert.match(JSON.stringify(response.outboundMessage?.rawPayload), /"interactive":\{"type":"(?:button|list|cta_url)"/);
    }

    for (const response of [productInput, noStock]) {
      assert.equal(response.outboundMessage?.messageType, "text");
      assert.equal((response.outboundMessage?.rawPayload as { interactive?: unknown } | undefined)?.interactive, undefined);
    }
    assert.match(noStock.outboundMessage?.body ?? "", /couldn't find an in-stock match/i);
  });
});

test("duplicate inbound WhatsApp webhook does not duplicate messages", async () => {
  await withWhatsAppDb(async (db) => {
    const rawBody = mockInboundBody({ eventId: "wa-event-duplicate", providerMessageId: "wa-message-duplicate", body: "Track my order" });

    const first = await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody) });
    const duplicate = await ingestWhatsAppWebhook(db, { rawBody, signature: createMockWhatsAppSignature(rawBody) });
    const events = await messageEventsForSession(db, first.session.id);

    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.message.id, first.message.id);
    assert.equal(events.length, 1);
    assert.equal(await webhookEventCount(db), 1);
  });
});

test("outbound WhatsApp message is sent through provider and persisted", async () => {
  await withWhatsAppDb(async (db) => {
    const result = await sendWhatsAppMessage(db, {
      toPhoneNumber: "+2348022222222",
      messageType: "text",
      body: "Pay exactly NGN 18,500 to this account.",
    });
    const events = await messageEventsForSession(db, result.session.id);

    assert.equal(result.session.phoneNumber, "+2348022222222");
    assert.equal(result.message.direction, "outbound");
    assert.equal(result.message.messageType, "text");
    assert.equal(result.message.body, "Pay exactly NGN 18,500 to this account.");
    assert.match(result.delivery.providerMessageId, /^mock_whatsapp_/);
    assert.equal(events.length, 1);
    assert.equal(await webhookEventCount(db), 0);
  });
});

test("conversation processing failures are persisted outside the rolled-back commerce transaction", async () => {
  await withWhatsAppDb(async (db) => {
    const rawBody = JSON.stringify({
      eventId: "wa-event-processing-failure-1",
      providerMessageId: "wa-message-processing-failure-1",
      fromPhoneNumber: "+2348022222292",
      messageType: "text",
      body: "Find me shoes",
    });
    const provider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      name: "failing-test-provider",
      sendMessage() {
        throw new Error("catalogue response delivery failed");
      },
    };

    await assert.rejects(() => ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      provider,
      conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer" }),
    }), /catalogue response delivery failed/i);

    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count, 0);
    const failure = await db.queryOne<{ provider_event_id: string; category: string; error_message: string }>(
      "SELECT provider_event_id, category, error_message FROM conversation_processing_failures WHERE provider = $1",
      ["failing-test-provider"],
    );
    assert.ok(failure);
    assert.equal(failure.provider_event_id, "wa-event-processing-failure-1");
    assert.equal(failure.category, "tool_error");
    assert.match(failure.error_message, /catalogue response delivery failed/i);

    await ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      provider: { ...mockWhatsAppProvider, name: "failing-test-provider" },
      conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer" }),
    });
    const recovered = await db.queryOne<{ resolved_at: string | null }>(
      "SELECT resolved_at FROM conversation_processing_failures WHERE provider = $1 AND provider_event_id = $2",
      ["failing-test-provider", "wa-event-processing-failure-1"],
    );
    assert.ok(recovered);
    assert.ok(recovered.resolved_at);
  });
});

test("invalid WhatsApp webhook signature is rejected before persistence", async () => {
  await withWhatsAppDb(async (db) => {
    const rawBody = mockInboundBody({ eventId: "wa-event-bad-signature", providerMessageId: "wa-message-bad-signature", body: "Hello" });

    await assert.rejects(() => ingestWhatsAppWebhook(db, { rawBody, signature: "sha256=bad" }), /Invalid WhatsApp webhook signature/);
    assert.equal(await messageCount(db), 0);
    assert.equal(await webhookEventCount(db), 0);
  });
});

async function assertWhatsAppProviderContract(provider: WhatsAppProvider): Promise<void> {
  const rawBody = mockInboundBody({ eventId: "wa-event-contract", providerMessageId: "wa-message-contract", body: "Register my shop" });
  const event = provider.parseInboundWebhook(rawBody);
  const delivery = await provider.sendMessage({
    toPhoneNumber: "+2348011111111",
    messageType: "text",
    body: "Let us set up your shop.",
  });

  assert.equal(provider.name, "mock");
  assert.equal(provider.verifyWebhookSignature(rawBody, createMockWhatsAppSignature(rawBody)), true);
  assert.equal(event.eventId, "wa-event-contract");
  assert.equal(event.messageType, "text");
  assert.equal(event.fromPhoneNumber, "+2348011111111");
  assert.match(delivery.providerMessageId, /^mock_whatsapp_/);
}

async function ingestMockWhatsApp(
  db: AppDatabase,
  eventId: string,
  body: string,
  fromPhoneNumber = "+2348011111111",
  options: {
    aiProvider?: CatalogueAiProvider;
    conversationPlanner?: ConversationPlanner;
    intent?: ChatIntent;
    roleContext?: ChatRoleContext;
    replyMode?: ConversationReplyMode;
    action?: ConversationAction;
    selectionIndex?: number;
    needsClarification?: boolean;
    clarificationQuestion?: string;
    mediaUrl?: string;
    appUrl?: string;
    messageType?: "text" | "image" | "audio" | "interactive" | "template" | "flow";
  } = {},
) {
  const rawBody = mockInboundBody({
    eventId,
    providerMessageId: `${eventId}-message`,
    fromPhoneNumber,
    body,
    mediaUrl: options.mediaUrl,
    messageType: options.messageType,
  });

  return ingestWhatsAppWebhook(db, {
    aiProvider: options.aiProvider,
    conversationPlanner: options.conversationPlanner ?? testConversationPlanner(options),
    appUrl: options.appUrl,
    rawBody,
    signature: createMockWhatsAppSignature(rawBody),
  });
}

function testConversationPlanner(options: {
  intent?: ChatIntent;
  roleContext?: ChatRoleContext;
  replyMode?: ConversationReplyMode;
  action?: ConversationAction;
  selectionIndex?: number;
  needsClarification?: boolean;
  clarificationQuestion?: string;
}): ConversationPlanner | undefined {
  if (!options.intent && !options.roleContext && !options.action && !options.selectionIndex && !options.needsClarification) {
    return undefined;
  }

  return {
    name: "test-llm",
    plan() {
      return testPlan(options);
    },
  };
}

function testPlan(options: {
  intent?: ChatIntent;
  roleContext?: ChatRoleContext;
  replyMode?: ConversationReplyMode;
  action?: ConversationAction;
  selectionIndex?: number;
  needsClarification?: boolean;
  clarificationQuestion?: string;
}) {
  return {
    intent: options.intent ?? "unknown",
    roleContext: options.roleContext ?? "unknown",
    confidence: 1,
    replyMode: options.replyMode ?? "text",
    action: options.action ?? "none",
    selectionIndex: options.selectionIndex ?? 0,
    needsClarification: options.needsClarification ?? false,
    clarificationQuestion: options.clarificationQuestion ?? "",
    language: "en-NG",
    reason: "test plan",
  };
}

async function registerSeller(db: AppDatabase): Promise<void> {
  await ingestMockWhatsApp(db, "wa-event-register-helper-1", "Register my shop", "+2348011111111", { intent: "seller_registration", roleContext: "seller" });
}

async function stageNativeCheckout(
  db: AppDatabase,
  options: { withPickup?: boolean; logisticsProvider?: LogisticsProvider; automatedCommerceWritesEnabled?: boolean } = {},
) {
  const withPickup = options.withPickup ?? true;
  const logisticsProvider = Object.hasOwn(options, "logisticsProvider") ? options.logisticsProvider : mockLogisticsProvider;
  const owner = await createUser(db, { phoneNumber: "+2348040000000", roles: ["merchant_owner"] });
  const pickup = withPickup ? await createAddress(db, { userId: owner.id, recipientName: "Safety Store", phoneNumber: owner.phoneNumber, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" }) : undefined;
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Safety Store", category: "fashion", whatsappNumber: owner.phoneNumber, pickupAddressId: pickup?.id, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Safety Store", slug: "safety-store", status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Safety Loafer", category: "fashion", basePrice: 4_500_000 });
  const variant = await createProductVariant(db, { productId: product.id, sku: "SAFETY-LOAFER-42", name: "Black / 42", price: 4_500_000, initialStock: 5 });
  await publishProduct(db, product.id);
  const now = new Date().toISOString();
  await db.execute(`INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at) VALUES ($1, 'safety-catalog', $2, 'safety-fingerprint', 'synced', $3, $4, $5)`,
    [variant.id, variant.sku, now, now, now]);
  const buyerPhone = "+2348020000000";
  const ingest = (event: Record<string, unknown>) => {
    const rawBody = JSON.stringify(event);
    return ingestWhatsAppWebhook(db, {
      rawBody,
      signature: createMockWhatsAppSignature(rawBody),
      conversationPlanner: testConversationPlanner({ intent: "buyer_discovery", roleContext: "buyer" }),
      metaCatalogId: "safety-catalog",
      addressFlowId: "safety-address-flow",
      logisticsProvider,
      automatedCommerceWritesEnabled: options.automatedCommerceWritesEnabled,
    });
  };
  await ingest({ eventId: "safety-search", providerMessageId: "safety-search", fromPhoneNumber: buyerPhone, messageType: "text", body: "Safety loafer" });
  await ingest({ eventId: "safety-cart", providerMessageId: "safety-cart", fromPhoneNumber: buyerPhone, messageType: "order", body: "catalog order", catalogOrder: { catalogId: "safety-catalog", items: [{ retailerId: variant.sku, quantity: 2 }] } });
  const staged = await ingest({ eventId: "safety-address", providerMessageId: "safety-address", fromPhoneNumber: buyerPhone, messageType: "interactive", body: "flow completed", flowResponse: { flow_type: "address", recipient_name: "Ada Buyer", line1: "1 Buyer Street", city: "Lekki", state: "Lagos" } });
  const action = await db.queryOne<{ id: string; payload_digest: string }>("SELECT id, payload_digest FROM pending_actions WHERE status = 'awaiting_confirmation' ORDER BY created_at DESC, id DESC LIMIT 1");
  return {
    action,
    buyerPhone,
    confirmationId: action ? `confirm_order:${action.id}:${action.payload_digest}` : `confirm_order:00000000-0000-0000-0000-000000000000:${"0".repeat(64)}`,
    ingest,
    merchant,
    product,
    staged,
    store,
    variant,
  };
}

async function createDownstreamOrderFixture(db: AppDatabase, session: Awaited<ReturnType<typeof getChatSession>>) {
  const metadata = session.metadata as { buyerDiscovery?: { recommendations?: Array<{ merchantId: string; storeId: string; variantId: string }> } };
  const recommendation = metadata.buyerDiscovery?.recommendations?.[0];
  const buyer = await findUserByPhoneNumber(db, session.phoneNumber);
  if (!recommendation || !buyer) throw new Error("Downstream order fixture requires a buyer recommendation session.");
  const address = await createAddress(db, { userId: buyer.id, recipientName: buyer.name ?? "Test Buyer", phoneNumber: buyer.phoneNumber, line1: "1 Test Street", city: "Ikeja", state: "Lagos" });
  const order = await createOrderFromVariant(db, {
    buyerId: buyer.id,
    merchantId: recommendation.merchantId,
    storeId: recommendation.storeId,
    productVariantId: recommendation.variantId,
    quantity: 1,
    deliveryAddressId: address.id,
    actor: { actorType: "user", actorId: buyer.id },
  });
  const payment = await initiatePayment(db, { orderId: order.id, actor: { actorType: "user", actorId: buyer.id } });
  const nextMetadata = {
    ...(session.metadata as Record<string, unknown>),
    buyerDiscovery: {
      ...(metadata.buyerDiscovery ?? {}),
      step: "ordered",
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentId: payment.id,
      paymentReference: payment.providerReference,
    },
  };
  await db.execute("UPDATE chat_sessions SET state = 'buyer_order_payment_pending', metadata_json = $1 WHERE id = $2", [JSON.stringify(nextMetadata), session.id]);
  return { session: await getChatSession(db, session.id), order, payment };
}

async function withWhatsAppDb(fn: (db: AppDatabase) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-whatsapp-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`, { sqlitePurpose: "isolated-test" });

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function mockInboundBody(input: {
  eventId: string;
  providerMessageId: string;
  body: string;
  fromPhoneNumber?: string;
  mediaUrl?: string;
  messageType?: "text" | "image" | "audio" | "interactive" | "template" | "flow";
}): string {
  return JSON.stringify({
    eventId: input.eventId,
    providerMessageId: input.providerMessageId,
    fromPhoneNumber: input.fromPhoneNumber ?? "+2348011111111",
    messageType: input.messageType ?? "text",
    body: input.body,
    mediaUrl: input.mediaUrl,
  });
}

function metaSignature(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

async function messageCount(db: AppDatabase): Promise<number> {
  return (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count ?? 0;
}

async function webhookEventCount(db: AppDatabase): Promise<number> {
  return (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM whatsapp_webhook_events"))?.count ?? 0;
}

async function productCount(db: AppDatabase): Promise<number> {
  return (await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM products"))?.count ?? 0;
}

function searchResult(title: string, price: number, availableForSale: number): CatalogueSearchResult {
  return {
    product: {
      id: title,
      storeId: "store-1",
      title,
      category: "beauty",
      images: [],
      basePrice: price,
      currency: "NGN",
      status: "published",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    variant: {
      id: `${title}-variant`,
      productId: title,
      sku: title,
      name: "Default",
      attributes: {},
      price,
      quantityAvailable: availableForSale,
      reservedQuantity: 0,
      availableForSale,
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    storeId: "store-1",
    merchantId: "merchant-1",
    storeName: "Ada Store",
    merchantName: "Ada Store",
    merchantVerificationStatus: "unverified",
    availableForSale,
  };
}
