import assert from "node:assert/strict";
import test from "node:test";

import {
  acceptableConversationalReply,
  composeConversationalReply,
  fallbackConversationalReply,
  openAiConversationalReplyPayload,
  type NeoCapability,
} from "../src/shared/conversation-about-neo";
import { commerceChatCapabilities, type CommerceCapabilitySwitches } from "../../../whatsapp/neo-commerce/src/commerce-capabilities";

const allOff: CommerceCapabilitySwitches = {
  automatedCommerceWritesEnabled: false,
  inWhatsAppPaymentAvailable: false,
  checkoutRefusedForSender: false,
  appUrlConfigured: false,
  sellerVerificationConfigured: false,
  sellerCatalogImportEnabled: false,
  retentionSellerAttentionEnabled: false,
  retentionPostPurchaseEnabled: false,
  retentionReorderEnabled: false,
  externalSupplyConfigured: false,
};

const ids = (switches: CommerceCapabilitySwitches) => commerceChatCapabilities(switches).map((capability) => capability.id);

test("the commerce chat describes only the abilities its switches leave reachable", () => {
  assert.deepEqual(ids(allOff), [
    "catalogue_discovery",
    "order_tracking",
    "order_remedies",
    "seller_registration",
    "product_creation",
    "seller_orders",
    "seller_payouts",
    "seller_customers",
    "human_support",
    "privacy_request",
  ]);
  const everything = ids({
    automatedCommerceWritesEnabled: true,
    inWhatsAppPaymentAvailable: true,
    checkoutRefusedForSender: false,
    appUrlConfigured: true,
    sellerVerificationConfigured: true,
    sellerCatalogImportEnabled: true,
    retentionSellerAttentionEnabled: true,
    retentionPostPurchaseEnabled: true,
    retentionReorderEnabled: true,
    externalSupplyConfigured: true,
  });
  for (const id of ["external_supply", "buyer_checkout", "post_purchase_support", "reorder", "seller_catalog_import", "seller_attention"]) {
    assert.ok(everything.includes(id), id);
    assert.ok(!ids(allOff).includes(id), id);
  }
  // Checkout needs the write switch, a provider that takes payment inside WhatsApp, and a sender staging would not refuse.
  // An unset write switch keeps the conversation's own default (on).
  assert.ok(!ids({ ...allOff, automatedCommerceWritesEnabled: true }).includes("buyer_checkout"));
  assert.ok(!ids({ ...allOff, inWhatsAppPaymentAvailable: true }).includes("buyer_checkout"));
  assert.ok(ids({ ...allOff, automatedCommerceWritesEnabled: undefined, inWhatsAppPaymentAvailable: true }).includes("buyer_checkout"));
  assert.ok(!ids({ ...allOff, automatedCommerceWritesEnabled: true, inWhatsAppPaymentAvailable: true, checkoutRefusedForSender: true }).includes("buyer_checkout"));
  // Catalogue import hands off to the web page, so it needs the app URL too.
  assert.ok(!ids({ ...allOff, sellerCatalogImportEnabled: true }).includes("seller_catalog_import"));
  // Verification is mentioned only when its signed Flow is configured.
  const registration = (switches: CommerceCapabilitySwitches) => commerceChatCapabilities(switches).find((capability) => capability.id === "seller_registration")?.summary;
  assert.doesNotMatch(registration(allOff) ?? "", /verify/i);
  assert.match(registration({ ...allOff, sellerVerificationConfigured: true }) ?? "", /verify/i);
});

test("no capability summary carries a number, price, link or an ability that is not wired at runtime", () => {
  for (const capability of commerceChatCapabilities({ ...allOff, automatedCommerceWritesEnabled: true, inWhatsAppPaymentAvailable: true, appUrlConfigured: true, sellerVerificationConfigured: true, sellerCatalogImportEnabled: true, retentionSellerAttentionEnabled: true, retentionPostPurchaseEnabled: true, retentionReorderEnabled: true, externalSupplyConfigured: true })) {
    assert.doesNotMatch(capability.summary, /\p{Nd}|[₦$%]|https?:/u, capability.id);
    // Availability alerts are never sent, chat cannot start a payout transfer and no path creates a group deal.
    assert.doesNotMatch(capability.summary, /\b(?:alert|notify|bank|transfer|create a group deal|start a group deal)\b/i, capability.id);
  }
});

const capabilities: NeoCapability[] = [
  { id: "catalogue_discovery", summary: "Find products from sellers on Neo" },
  { id: "order_tracking", summary: "Track your orders" },
];

test("the deterministic about-Neo answer lists every live capability as text", () => {
  assert.equal(
    fallbackConversationalReply({ kind: "about_neo", body: "Tell me the things you can do", capabilities }),
    "I’m Neo. Here’s what I can do for you in this chat right now:\n• Find products from sellers on Neo\n• Track your orders\nJust tell me what you need.",
  );
  assert.equal(fallbackConversationalReply({ kind: "closing", body: "Okay, cool I'll let you know what I need help with later", capabilities }), "No problem. I’m here whenever you need me.");
  assert.equal(fallbackConversationalReply({ kind: "closing", body: "Thanks a lot", capabilities }), "You’re welcome! I’m here whenever you need me.");
});

test("model conversational replies are checked before use and replaced when unusable", async () => {
  const about = { kind: "about_neo" as const, body: "what can you do", capabilities };
  const closing = { kind: "closing" as const, body: "I'll let you know later", capabilities };
  assert.equal(acceptableConversationalReply(about, "I can help you:\n• find products\n• track orders\nWhat do you need?"), "I can help you:\n• find products\n• track orders\nWhat do you need?");
  for (const unusable of [
    "",
    "Visit https://neo.ng",
    "Delivery costs ₦2,000",
    "Call 08012345678",
    "<b>hi</b>",
    "x".repeat(901),
    42,
    "I give you free delivery and discounts on every order, guaranteed!",
    "I offer cashback and the lowest prices in Lagos.",
    "I can alert you when something is back in stock.",
    "Yes, you can start a group deal with friends.",
  ]) {
    assert.equal(acceptableConversationalReply(about, unusable), undefined, String(unusable));
  }
  assert.equal(acceptableConversationalReply(closing, "Sure thing! I’ll be right here 😊"), "Sure thing! I’ll be right here 😊");
  // A composed emoji keeps its zero-width joiner; "feel free" is a courtesy, not an offer.
  assert.equal(acceptableConversationalReply(closing, "Feel free to message me anytime 👨‍💻"), "Feel free to message me anytime 👨‍💻");
  for (const pushy of [
    "No problem. What product would you like to find?",
    "Okay! Meanwhile, check our deals.",
    "Bye! Come back to shop soon",
    "Let me know when you want to track something.",
    "Sure, your cart will be waiting.",
    "x".repeat(161),
  ]) {
    assert.equal(acceptableConversationalReply(closing, pushy), undefined, pushy);
  }

  assert.deepEqual(await composeConversationalReply(undefined, about), { body: fallbackConversationalReply(about), source: "fallback" });
  const accepted = await composeConversationalReply(async () => "Anytime! I’m here when you’re ready.", closing);
  assert.equal(accepted.body, "Anytime! I’m here when you’re ready.");
  assert.equal(accepted.source, "model");
  const rejected = await composeConversationalReply(async () => "Okay. What would you like to buy?", closing);
  assert.deepEqual([rejected.body, rejected.source, rejected.failure], [fallbackConversationalReply(closing), "fallback", "rejected_text"]);
  const failed = await composeConversationalReply(async () => { throw new Error("timeout"); }, about);
  assert.deepEqual([failed.body, failed.source, failed.failure], [fallbackConversationalReply(about), "fallback", "provider_error"]);
});

test("an about-Neo answer may say plainly what Neo cannot do, but never claims an unwired or switched-off ability", () => {
  const live = { kind: "about_neo" as const, capabilities };
  for (const honest of [
    "I can’t notify you when something is back in stock yet, but I can find products from sellers on Neo.",
    "I can't transfer money to your bank. I can track your orders, though.",
    "Group buys aren't something I can do here yet.",
    "I can’t take payment here yet, but I can find products and track your orders.",
    "Payment isn't available in this chat yet.",
  ]) assert.equal(acceptableConversationalReply(live, honest), honest, honest);
  for (const claim of [
    "I can alert you when something is back in stock.",
    "Sure! Add items, then check out and pay right here.",
    "I can reorder what you bought before.",
    "I can import your catalogue from Instagram.",
    "I can show options from outside Neo too.",
    // A negation elsewhere in the sentence does not cancel a claim.
    "Not only can I find products, I can also let you check out and pay right here.",
    "I don't just find products, I also send alerts when things are back in stock.",
  ]) assert.equal(acceptableConversationalReply(live, claim), undefined, claim);
  // The same checkout wording is fine once checkout is live.
  const withCheckout = { kind: "about_neo" as const, capabilities: [...capabilities, { id: "buyer_checkout", summary: "Build a cart, check out and pay without leaving WhatsApp" }] };
  assert.equal(acceptableConversationalReply(withCheckout, "Sure! Add items, then check out and pay right here."), "Sure! Add items, then check out and pay right here.");
});

test("a faithful full capability list is never rejected for its length", () => {
  const many = commerceChatCapabilities({ ...allOff, automatedCommerceWritesEnabled: true, inWhatsAppPaymentAvailable: true, appUrlConfigured: true, sellerVerificationConfigured: true, sellerCatalogImportEnabled: true, retentionSellerAttentionEnabled: true, retentionPostPurchaseEnabled: true, retentionReorderEnabled: true, externalSupplyConfigured: true });
  assert.ok(many.length >= 14);
  const context = { kind: "about_neo" as const, body: "what can you do", capabilities: many };
  const full = fallbackConversationalReply(context);
  assert.equal(acceptableConversationalReply(context, full), full);
  assert.equal(acceptableConversationalReply(context, `${full}\n${"Extra line.\n".repeat(8)}`), undefined);
  // The deterministic list for the minimum set of switches is itself an acceptable answer.
  const minimal = { kind: "about_neo" as const, body: "what can you do", capabilities: commerceChatCapabilities(allOff) };
  assert.equal(acceptableConversationalReply(minimal, fallbackConversationalReply(minimal)), fallbackConversationalReply(minimal));
});

test("the about-Neo model request carries the live capability list and a strict reply schema", () => {
  const payload = openAiConversationalReplyPayload("gpt-test", { kind: "about_neo", body: "can you book flights?", capabilities });
  const [system, user] = payload.input as Array<{ role: string; content: string }>;
  assert.match(system!.content, /only truth about your abilities/);
  assert.match(system!.content, /can't do that here yet/);
  assert.deepEqual(JSON.parse(user!.content), { message: "can you book flights?", capabilities: capabilities.map((capability) => capability.summary) });
  const closing = openAiConversationalReplyPayload("gpt-test", { kind: "closing", body: "bye", capabilities });
  assert.deepEqual(JSON.parse((closing.input as Array<{ content: string }>)[1]!.content), { message: "bye" });
  assert.match((closing.input as Array<{ content: string }>)[0]!.content, /Do not ask a question/);
});
