import "./support/block-network";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

import { createProduct, createProductVariant, publishProduct } from "../src/commerce/catalog";
import { createAddress, createMerchant, createStore, createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { claimNextInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockPaymentProvider } from "../src/shared/payments";
import { createRuntimeWorkerHandlers, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { whatsappRouteDirectoryFromEnv } from "../src/shared/whatsapp-routing";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

const SECRET = "same-second-secret";
const SECOND = 1785758400;
const greeting = /^Hello! I’m Neo/;
const orders = /^I couldn’t find any orders/;
const help = /what I can do for you/;
const late = /arrived after a newer one/;

type Sent = { id: string; text?: string; tap?: string; basket?: string; address?: string; second?: number };

/** One person's WhatsApp chat with the Commerce number: signed Meta payloads in, the texts Neo sends out. */
async function openChat(conversationPlanner = mockConversationPlanner, paymentProvider = mockPaymentProvider) {
  const db = openTestDatabase();
  await runMigrations(db);
  const replies: string[] = [];
  const shown: { buttons: string[]; flowToken?: string }[] = [];
  const provider: WhatsAppProvider = {
    ...createMetaWhatsAppProvider({ appSecret: SECRET, accessToken: "unused", phoneNumberId: "phone-commerce" }),
    sendMessage(message) {
      replies.push(message.body ?? message.interactive?.body ?? "");
      const interactive = message.interactive as { buttons?: Array<{ id: string }>; flowToken?: string } | undefined;
      shown.push({ buttons: interactive?.buttons?.map((button) => button.id) ?? [], flowToken: interactive?.flowToken });
      return { providerMessageId: `wamid.${randomUUID()}`, rawPayload: { accepted: true } };
    },
  };
  const channelRoutes = whatsappRouteDirectoryFromEnv({
    APP_ENV: "test",
    WHATSAPP_NUMBER_ROUTES: JSON.stringify([{
      routeId: "commerce-primary", businessAccountId: "waba-commerce", phoneNumberId: "phone-commerce", displayPhoneNumber: "+2348011111111",
      tenantId: "neo", domain: "commerce", environment: "test", eventContractVersion: "neo-commerce-provider-events-v1",
      turnContractVersion: "neo-commerce-whatsapp-turn-v1", credentialProfileId: "commerce-meta-primary", credentialVersion: "commerce-meta-test-a",
      featureProfileId: "commerce-whatsapp-primary", templateProfileId: "commerce-templates-primary", flowProfileId: "commerce-flows-primary",
      evidenceProfileId: "commerce-release-primary", enabled: true,
    }]),
  });
  const handlers = createRuntimeWorkerHandlers(db, {
    whatsappProvider: provider, whatsappProvidersByRouteId: new Map([["commerce-primary", provider]]), paymentProvider,
    logisticsProvider: mockLogisticsProvider, conversationPlanner, whatsappDeliveryMode: "outbox",
    paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true,
    metaCatalogId: "catalog", addressFlowId: "address-flow", identityHashSecret: "same-second-identity-secret-32-characters",
  });
  return {
    db, handlers, replies, shown,
    async receive(...messages: Sent[]) {
      const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "waba-commerce", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "phone-commerce" },
        messages: messages.map(({ id, text, tap, basket, address, second = 0 }) => ({
          id: `wamid.${id}`, from: "2348000000001", timestamp: String(SECOND + second),
          ...(tap ? { type: "interactive", interactive: { type: "button_reply", button_reply: { id: tap, title: tap } } }
            : basket ? { type: "order", order: { catalog_id: "catalog", product_items: [{ product_retailer_id: basket, quantity: 2, item_price: 45000, currency: "NGN" }] } }
            : address ? { type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { name: "flow", response_json: JSON.stringify({ flow_type: "address", flow_token: address, recipient_name: "Ada Buyer", line1: "1 Buyer Street", city: "Lekki", state: "Lagos" }) } } }
            : { type: "text", text: { body: text } }),
        })),
      } }] }] });
      return await receiveWhatsAppCallback(db, {
        provider, rawBody, signature: `sha256=${createHmac("sha256", SECRET).update(rawBody).digest("hex")}`, channelRoutes, environment: "test",
      });
    },
    async answer(worker = "worker", active = handlers) {
      for (let pass = 0; pass < 20; pass += 1) {
        const { inbox, outbox } = await runDurableWorkerOnce(db, active, { workerId: worker });
        if (!inbox && !outbox) return;
      }
      assert.fail("the worker never came to rest");
    },
    async outcomes() {
      return (await db.query<{ outcome: string | null }>("SELECT outcome FROM inbox_events ORDER BY receipt_order")).map((row) => row.outcome);
    },
  };
}

/** One product a buyer can order, listed in the catalogue behind the Commerce number. */
async function listProduct({ db }: Awaited<ReturnType<typeof openChat>>): Promise<string> {
  const phoneNumber = "+2348000000009";
  const owner = await createUser(db, { phoneNumber, roles: ["merchant_owner"] });
  const pickup = await createAddress(db, { userId: owner.id, recipientName: "Shop", phoneNumber, line1: "20 Warehouse Road", city: "Ikeja", state: "Lagos" });
  const merchant = await createMerchant(db, { ownerUserId: owner.id, businessName: "Shoe Shop", category: "fashion", whatsappNumber: phoneNumber, pickupAddressId: pickup.id, status: "active" });
  const store = await createStore(db, { merchantId: merchant.id, name: "Shoe Shop", slug: "shoe-shop", status: "active" });
  const product = await createProduct(db, { storeId: store.id, title: "Black Loafer", category: "fashion", basePrice: 45_000_00 });
  const variant = await createProductVariant(db, { productId: product.id, sku: "LOAFER-42", name: "Black / 42", price: 45_000_00, initialStock: 9 });
  await publishProduct(db, product.id);
  await db.execute(
    `INSERT INTO meta_catalog_items (product_variant_id, catalog_id, product_retailer_id, fingerprint, sync_status, last_synced_at, created_at, updated_at)
     VALUES ($1, 'catalog', $2, 'f', 'synced', $3, $3, $3)`, [variant.id, variant.sku, new Date().toISOString()],
  );
  return variant.sku;
}

function assertReplies(replies: string[], expected: RegExp[]) {
  assert.equal(replies.length, expected.length, replies.join("\n"));
  expected.forEach((pattern, index) => assert.match(replies[index]!, pattern));
}

for (const [name, first, second] of [
  ["the greeting first", { id: "hello", text: "Hello Neo" }, { id: "orders", text: "my orders" }],
  ["the question first", { id: "orders", text: "my orders" }, { id: "hello", text: "Hello Neo" }],
] as const) {
  test(`a message is answered when the last answered one carries the same second, ${name}`, async () => {
    const chat = await openChat();
    try {
      await chat.receive(first);
      await chat.answer();
      await chat.receive(second);
      await chat.answer();
      assert.deepEqual(await chat.outcomes(), ["processed", "processed"]);
      assertReplies(chat.replies, first.id === "hello" ? [greeting, orders] : [orders, /^Hello!/]);
    } finally {
      await chat.db.close();
    }
  });
}

test("three messages and a tap from one second are answered in the order they arrived", async () => {
  const chat = await openChat();
  try {
    await chat.receive({ id: "a", text: "Hello Neo" }, { id: "b", text: "my orders" }, { id: "c", text: "What can you do?" });
    await chat.receive({ id: "d", tap: "my orders" });
    await chat.answer();
    assert.deepEqual(await chat.outcomes(), ["processed", "processed", "processed", "processed"]);
    assertReplies(chat.replies, [greeting, orders, help, orders]);
  } finally {
    await chat.db.close();
  }
});

test("an older message is still late, and a message delivered again is still ignored", async () => {
  const chat = await openChat();
  try {
    await chat.receive({ id: "a", text: "Hello Neo" });
    await chat.receive({ id: "b", text: "my orders" });
    await chat.answer();
    await chat.receive({ id: "a", text: "Hello Neo" }, { id: "b", text: "my orders" });
    await chat.answer();
    assertReplies(chat.replies, [greeting, orders]);
    await chat.receive({ id: "older", text: "What can you do?", second: -1 });
    await chat.answer();
    assert.deepEqual(await chat.outcomes(), ["processed", "processed", "late_read_only"]);
    assertReplies(chat.replies, [greeting, orders, late]);
  } finally {
    await chat.db.close();
  }
});

test("a message waits for an earlier one from the same second that has to be tried again", async () => {
  const chat = await openChat();
  try {
    await chat.receive({ id: "a", text: "Hello Neo" });
    await chat.receive({ id: "b", text: "my orders" });
    const start = Date.now();
    const failed = await runDurableWorkerOnce(chat.db, { ...chat.handlers, inbox() { throw new Error("temporary outage"); } }, { now: new Date(start).toISOString() });
    assert.equal(failed.inbox?.status, "retry");
    assert.equal(await claimNextInboxEvent(chat.db, "second-worker", { now: new Date(start).toISOString() }), undefined);
    for (let pass = 1; pass <= 4; pass += 1) await runDurableWorkerOnce(chat.db, chat.handlers, { now: new Date(start + pass * 5_000).toISOString() });
    assert.deepEqual(await chat.outcomes(), ["processed", "processed"]);
    assertReplies(chat.replies, [greeting, orders]);
  } finally {
    await chat.db.close();
  }
});

test("the confirm button of an order tapped twice in one second gives one order and one payment", async () => {
  const chat = await openChat({
    ...mockConversationPlanner,
    async plan(input) {
      return { ...await mockConversationPlanner.plan(input), intent: "buyer_discovery", roleContext: "buyer", confidence: 1 };
    },
  }, { ...mockPaymentProvider, name: "paystack" });
  try {
    const basket = await listProduct(chat);
    await chat.receive({ id: "buyer-search", text: "black loafer", second: -30 });
    await chat.answer();
    await chat.receive({ id: "basket", basket, second: -20 });
    await chat.answer();
    const form = chat.shown.at(-1)?.flowToken;
    assert.ok(form, chat.replies.join("\n"));
    await chat.receive({ id: "address", address: form, second: -10 });
    await chat.answer();
    const confirm = chat.shown.at(-1)?.buttons.find((id) => id.startsWith("confirm_order:"));
    assert.ok(confirm, chat.replies.join("\n"));

    chat.replies.length = 0;
    await chat.receive({ id: "tap-1", tap: confirm });
    await chat.receive({ id: "tap-2", tap: confirm });
    await chat.answer();
    assert.deepEqual((await chat.outcomes()).slice(-2), ["processed", "processed"]);
    assert.deepEqual(await chat.db.query(`SELECT (SELECT COUNT(*)::int FROM orders) AS orders, (SELECT COUNT(*)::int FROM payments) AS payments,
      (SELECT COUNT(*)::int FROM outbox_commands WHERE command_type = 'payment_initialize') AS provider_starts, (SELECT reserved_quantity FROM product_variants) AS reserved`),
    [{ orders: 1, payments: 1, provider_starts: 1, reserved: 2 }]);
    // The order, how to pay, and for the second tap that the button was used. Nothing that reads as a failure.
    assert.equal(chat.replies.length, 3, chat.replies.join("\n"));
    for (const expected of [/^Black Loafer is awaiting payment/, /^Payment instructions for Black Loafer/, /^This confirmation has already been used/]) {
      assert.equal(chat.replies.filter((reply) => expected.test(reply)).length, 1, chat.replies.join("\n"));
    }
  } finally {
    await chat.db.close();
  }
});

test("two workers take three messages of one second one at a time, in the order they arrived", async () => {
  const chat = await openChat();
  try {
    await chat.receive({ id: "a", text: "Hello Neo" }, { id: "b", text: "my orders" }, { id: "c", text: "What can you do?" });
    // The first worker is just claiming the first message: its row is locked, its status not changed yet.
    let locked!: () => void;
    let finish!: () => void;
    const claiming = new Promise<void>((resolve) => { locked = resolve; });
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const first = chat.db.transaction(async (transaction) => {
      await transaction.query("SELECT id FROM inbox_events ORDER BY receipt_order LIMIT 1 FOR UPDATE");
      locked();
      await finished;
    });
    try {
      await Promise.race([claiming, first]);
      assert.equal(await claimNextInboxEvent(chat.db, "worker-2"), undefined, "the second worker must not take a later message");
    } finally {
      finish();
      await first;
    }

    const handled: string[] = [];
    let running = 0;
    const handlers: typeof chat.handlers = {
      ...chat.handlers,
      async inbox(event) {
        running += 1;
        assert.equal(running, 1, "two messages of one chat were handled at the same time");
        handled.push(event.providerEventId);
        try { return await chat.handlers.inbox(event); } finally { running -= 1; }
      },
    };
    await Promise.all([chat.answer("worker-1", handlers), chat.answer("worker-2", handlers)]);
    await chat.answer("worker-1", handlers);
    assert.deepEqual(handled.map((id) => id.replace(/^.*wamid\./, "")), ["a", "b", "c"]);
    assert.deepEqual(await chat.outcomes(), ["processed", "processed", "processed"]);
    assert.equal(chat.replies.length, 3, chat.replies.join("\n"));
    for (const expected of [greeting, orders, help]) assert.equal(chat.replies.filter((reply) => expected.test(reply)).length, 1, chat.replies.join("\n"));
  } finally {
    await chat.db.close();
  }
});
