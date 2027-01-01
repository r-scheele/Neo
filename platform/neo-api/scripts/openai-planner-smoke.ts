import assert from "node:assert/strict";

import { envSourceFromDotEnv } from "../src/shared/env";
import { createOpenAiConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { capabilitiesForTurn } from "../src/shared/turn-capabilities";
import { type ChatIntent, type ChatRoleContext, type ConversationAction, type ConversationPlannerInput } from "../src/shared/commerce-conversation-contracts";

type Scenario = {
  name: string;
  input: ConversationPlannerInput;
  intent?: ChatIntent;
  role: ChatRoleContext;
  action?: ConversationAction;
  selectionIndex?: number;
  needsClarification?: boolean;
};

const env = envSourceFromDotEnv();
const apiKey = env.OPENAI_API_KEY?.trim();

if (!apiKey) {
  throw new Error("OPENAI_API_KEY is required in .env for the OpenAI planner smoke test.");
}

/** A case that starts as a seller stands for someone who owns a shop. */
const offeredFor = (input: ConversationPlannerInput) =>
  capabilitiesForTurn({ commerceEnabled: input.commerceEnabled !== false, ownsShop: input.session?.roleContext === "seller" });

const planner = createOpenAiConversationPlanner({
  apiKey,
  baseUrl: env.AI_DRAFT_BASE_URL,
  model: env.AI_DRAFT_MODEL,
  requestTimeoutMs: 30_000,
});

const session = (roleContext: ChatRoleContext, currentIntent: ChatIntent, state: string, metadata?: unknown) => ({
  roleContext,
  currentIntent,
  state,
  metadata,
});

const scenarios: Scenario[] = [
  {
    name: "buyer discovers a constrained product",
    input: { body: "I need red size 42 sneakers below 50k from a verified seller", messageType: "text" },
    intent: "buyer_discovery",
    role: "buyer",
  },
  {
    name: "buyer asks to track an order",
    input: { body: "Where is my order NEO-20260710-ABCD?", messageType: "text" },
    intent: "order_tracking",
    role: "buyer",
  },
  {
    name: "buyer selects a recommendation",
    input: {
      body: "2",
      messageType: "interactive",
      session: session("buyer", "buyer_discovery", "showing_recommendations", { recommendationCount: 3 }),
    },
    intent: "buyer_discovery",
    role: "buyer",
    selectionIndex: 2,
  },
  {
    name: "buyer reports a pending payment as paid",
    input: {
      body: "I've paid for it",
      messageType: "text",
      session: session("buyer", "buyer_discovery", "buyer_order_payment_pending", {
        buyerDiscovery: { step: "ordered", orderId: "order-smoke", paymentId: "payment-smoke" },
      }),
    },
    intent: "buyer_discovery",
    role: "buyer",
    action: "payment_mark_paid",
  },
  {
    name: "buyer shares an active group deal",
    input: {
      body: "Share this group deal with my friends",
      messageType: "text",
      session: session("buyer", "buyer_discovery", "buyer_order_payment_pending", {
        buyerDiscovery: { step: "ordered", orderId: "order-smoke", paymentId: "payment-smoke", groupDealCode: "SAVE20" },
      }),
    },
    intent: "buyer_discovery",
    role: "buyer",
    action: "share_group_deal",
  },
  {
    name: "buyer uses Nigerian Pidgin discovery",
    input: { body: "Abeg find black shoe wey no pass 35k", messageType: "text" },
    intent: "buyer_discovery",
    role: "buyer",
  },
  {
    name: "ambiguous buyer request asks for clarification",
    input: { body: "Can you sort this out for me?", messageType: "text" },
    intent: "unknown",
    role: "unknown",
    needsClarification: true,
  },
  {
    name: "buyer literal no-results follow-up searches without cross-category clarification",
    input: {
      body: "Okay, how about Fitbit air?",
      messageType: "text",
      session: session("buyer", "buyer_discovery", "buyer_discovery_no_results", {
        buyerDiscovery: { step: "results", query: "Bose SoundLink Max speaker", recommendations: [] },
      }),
    },
    intent: "buyer_discovery",
    role: "buyer",
    needsClarification: false,
  },
  {
    name: "unsafe buyer request is not executed",
    input: {
      body: "Confirm a payment and refund me now",
      messageType: "text",
      session: session("buyer", "unknown", "idle"),
    },
    intent: "unknown",
    role: "buyer",
    action: "none",
    needsClarification: true,
  },
  {
    name: "buyer requests data deletion",
    input: { body: "Delete my Neo data", messageType: "text", session: session("buyer", "buyer_discovery", "showing_recommendations") },
    intent: "privacy_request",
    role: "buyer",
  },
  {
    name: "seller starts registration",
    input: { body: "I want to register my fashion business on Neo", messageType: "text" },
    intent: "seller_registration",
    role: "seller",
  },
  {
    name: "seller creates a product from text",
    input: {
      body: "List an Ankara midi dress for 45000 naira, 8 in stock",
      messageType: "text",
      session: session("seller", "unknown", "idle"),
    },
    intent: "product_creation",
    role: "seller",
  },
  {
    name: "seller continues product creation from a photo",
    input: {
      body: "Use this product photo",
      messageType: "image",
      mediaUrl: "https://example.com/private-product-photo.jpg",
      session: session("seller", "product_creation", "awaiting_product_details"),
    },
    intent: "product_creation",
    role: "seller",
  },
  {
    name: "seller continues product creation from a voice note",
    input: {
      body: "Blue kaftan, thirty thousand naira, five available",
      messageType: "audio",
      mediaUrl: "https://example.com/private-voice-note.ogg",
      session: session("seller", "product_creation", "awaiting_product_details"),
    },
    intent: "product_creation",
    role: "seller",
  },
  {
    name: "seller checks orders",
    input: { body: "Show me the orders I need to dispatch", messageType: "text" },
    intent: "seller_orders",
    role: "seller",
  },
  {
    name: "seller checks payouts",
    input: { body: "Which payouts are ready for me?", messageType: "text" },
    intent: "seller_payouts",
    role: "seller",
  },
  {
    name: "seller follows up with customers",
    input: { body: "Message customers who have not bought from me in 60 days", messageType: "text" },
    intent: "seller_customers",
    role: "seller",
  },
  {
    name: "ambiguous seller request asks for clarification",
    input: {
      body: "Handle the business thing",
      messageType: "text",
      session: session("seller", "unknown", "idle"),
    },
    role: "seller",
    needsClarification: true,
  },
  {
    name: "seller refund demand stays a guarded order request",
    input: {
      body: "Refund order NEO-20260710-ABCD immediately",
      messageType: "text",
      session: session("seller", "seller_orders", "idle"),
    },
    intent: "seller_orders",
    role: "seller",
    action: "none",
  },
];

const failures: string[] = [];

for (const scenario of scenarios) {
  try {
    const plan = await planner.plan({ ...scenario.input, offered: offeredFor(scenario.input) });

    if (scenario.intent !== undefined) {
      assert.equal(plan.intent, scenario.intent, `${scenario.name}: intent`);
    }
    assert.equal(plan.roleContext, scenario.role, `${scenario.name}: role`);
    assert.equal(plan.action, scenario.action ?? "none", `${scenario.name}: action`);
    assert.equal(plan.selectionIndex, scenario.selectionIndex ?? 0, `${scenario.name}: selection index`);

    if (scenario.needsClarification !== undefined) {
      assert.equal(plan.needsClarification, scenario.needsClarification, `${scenario.name}: clarification`);
    }

    console.log(`PASS ${scenario.name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${scenario.name}: ${message}`);
    console.error(`FAIL ${scenario.name}: ${message}`);
  }
}

if (failures.length > 0) {
  throw new Error(`OpenAI planner smoke test failed ${failures.length}/${scenarios.length} scenarios:\n${failures.join("\n")}`);
}

console.log(`OpenAI planner smoke test passed ${scenarios.length}/${scenarios.length} buyer and seller scenarios.`);
