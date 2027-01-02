import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { nativeContext, nativeRecent } from "../../../whatsapp/neo-commerce/src/native-context";

test("Native keeps simultaneous tasks and their public references without sending private records", () => {
  const item = { id: "saved_home", kind: "home_search" as const, label: "Yaba flat", waitingFor: "move-in date", tenantId: "private" };
  const context = nativeContext({
    body: "back to the flat", messageType: "text", mediaUrl: "private", openItems: [item],
    session: { roleContext: "buyer", currentIntent: "buyer_discovery", state: "results", metadata: {
      buyerDiscovery: { paymentReference: "private", pendingLocation: { address: "private" } },
      commerceState: {
        buyer: { productQuery: "shoes", cartId: "private" },
        activeGoals: [{ type: "search_products", status: "suspended" }, { type: "modify_cart", status: "completed" }],
        lastConfirmedAction: "order_created:private", unresolvedQuestions: ["What size?", "Contact 08012345678"],
        focus: { actorUserId: "private" },
      },
    } },
  });
  assert.deepEqual(context.goals, { saved_home: "Yaba flat", search_products: "suspended" });
  assert.equal(context.lastTalkedAbout, "buyer_discovery");
  assert.equal(context.session?.state, "results");
  assert.equal(context.message, "back to the flat");
  assert.equal(context.openItems[0]?.waitingFor, "move-in date");
  assert.deepEqual(context.taskHints, ["Confirmed: order_created", "Open question: What size?", "Open question: Contact [number]", "Shopping for: shoes"]);
  assert.doesNotMatch(JSON.stringify(context), /private|08012345678/);
});

test("Native does not infer focus from a saved home or carry disabled Commerce context", () => {
  const context = nativeContext({
    messageType: "text", commerceEnabled: false,
    openItems: [{ id: "saved_home", kind: "home_search", label: "Yaba flat" }],
    session: { roleContext: "seller", state: "private", currentIntent: "seller_orders" },
  });
  assert.equal(context.session, null);
  assert.equal(context.lastTalkedAbout, null);
  assert.deepEqual(context.recent, []);
  assert.deepEqual(context.goals, { saved_home: "Yaba flat" });
});

test("Native keeps shown positions, selection and public order references across switches", () => {
  const result = nativeContext({ messageType: "text", body: "what about the first one?",
    session: { roleContext: "seller", currentIntent: "seller_orders", state: "selected", metadata: {
      sellerOrders: { selectedOrderNumber: "ORD-A", selectedOrderId: "private" },
      buyerDiscovery: { orderNumber: "ORD-B", selectedVariantId: "private", recommendations: [
        { title: "Sneakers", variantId: "other" }, { title: "Boots", variantId: "private" },
      ] },
    } },
  });
  assert.deepEqual(result.taskHints, ["Buyer order: ORD-B", "Seller order: ORD-A", "Option 1: Sneakers", "Option 2 (selected): Boots"]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("Native sends only six recent messages in order, without earlier profile details, secrets, links or long numbers", () => {
  const recent = nativeRecent({
    firstMessage: "private profile", aboutThemselves: ["private name"],
    recent: [
      { from: "person", text: "private old message" },
      { from: "neo", text: "Which flat?" },
      { from: "person", text: "The Yaba one" },
      { from: "neo", text: "See https://private.example/token" },
      { from: "person", text: "Call 08012345678" },
      { from: "neo", text: "Anything else?" },
      { from: "person", text: "my PIN is 5432" },
    ],
  });
  const context = nativeContext({ messageType: "text", body: "Back to it", recent });
  assert.equal(context.recent.length, 6);
  assert.deepEqual(context.recent.slice(0, 2), [{ from: "neo", text: "Which flat?" }, { from: "person", text: "The Yaba one" }]);
  assert.doesNotMatch(JSON.stringify(context), /private|08012345678|5432/);
  assert.deepEqual(nativeRecent(undefined), []);
});
