import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";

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

type Sent = { id: string; text?: string; tap?: string; second?: number };

/** One person's WhatsApp chat with the Commerce number: signed Meta payloads in, the texts Neo sends out. */
async function openChat() {
  const db = openTestDatabase();
  await runMigrations(db);
  const replies: string[] = [];
  const provider: WhatsAppProvider = {
    ...createMetaWhatsAppProvider({ appSecret: SECRET, accessToken: "unused", phoneNumberId: "phone-commerce" }),
    sendMessage(message) {
      replies.push(message.body ?? message.interactive?.body ?? "");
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
    whatsappProvider: provider, whatsappProvidersByRouteId: new Map([["commerce-primary", provider]]), paymentProvider: mockPaymentProvider,
    logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "outbox",
    paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true,
  });
  return {
    db, handlers, replies,
    async receive(...messages: Sent[]) {
      const rawBody = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "waba-commerce", changes: [{ field: "messages", value: {
        metadata: { phone_number_id: "phone-commerce" },
        messages: messages.map(({ id, text, tap, second = 0 }) => ({
          id: `wamid.${id}`, from: "2348000000001", timestamp: String(SECOND + second),
          ...(tap ? { type: "interactive", interactive: { type: "button_reply", button_reply: { id: tap, title: tap } } } : { type: "text", text: { body: text } }),
        })),
      } }] }] });
      return await receiveWhatsAppCallback(db, {
        provider, rawBody, signature: `sha256=${createHmac("sha256", SECRET).update(rawBody).digest("hex")}`, channelRoutes, environment: "test",
      });
    },
    async answer() {
      for (let pass = 0; pass < 20; pass += 1) {
        const { inbox, outbox } = await runDurableWorkerOnce(db, handlers);
        if (!inbox && !outbox) return;
      }
      assert.fail("the worker never came to rest");
    },
    async outcomes() {
      return (await db.query<{ outcome: string | null }>("SELECT outcome FROM inbox_events ORDER BY receipt_order")).map((row) => row.outcome);
    },
  };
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
