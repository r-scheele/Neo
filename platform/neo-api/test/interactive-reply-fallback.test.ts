// A button or list reply that Meta rejects as unsupported is answered once in plain text.
import assert from "node:assert/strict";
import test from "node:test";

import { alertRoute } from "./neo-demand-receipt-fixture";
import { canonicalEntryFromVerifiedRoute } from "../src/shared/identity";
import { listReminders, pauseReminder } from "../src/neo-core/reminders";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { enqueueOutboxCommand, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockPaymentProvider } from "../src/shared/payments";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createOutboxWhatsAppProvider, createRuntimeWorkerHandlers, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import type { WhatsAppInteractiveMessage } from "../src/shared/whatsapp-contracts";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

const phone = "+2348000000046";
const buttons: WhatsAppInteractiveMessage = { type: "button", body: "Tap to confirm your reminder.",
  buttons: [{ id: "Confirm reminder", title: "Confirm reminder" }, { id: "Cancel", title: "Cancel" }] };

/** Sends one queued reply through the real Meta adapter. `answers` are the provider's responses in order. */
async function send(input: WhatsAppInteractiveMessage | "review" | "expired" | "reminders" | "stop" | "actions" | "changed" | "replaced" | "wrongOwner", answers: Array<{ status: number; code?: number } | "timeout">,
  { aggregateType = "conversation", sourceEventId = "source-event" } = {}) {
  const db = openTestDatabase();
  const original = globalThis.fetch;
  const sent: Array<Record<string, any>> = [];
  globalThis.fetch = (async (_url, init) => {
    sent.push(JSON.parse(await new Response(init?.body).text()));
    const answer = answers[sent.length - 1] ?? { status: 200 };
    if (answer === "timeout") throw Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
    return new Response(JSON.stringify(answer.status === 200 ? { messages: [{ id: `wamid.${sent.length}` }] }
      : { error: { message: "Rejected", code: answer.code } }), { status: answer.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await runMigrations(db);
    const provider = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "phone" });
    let interactive: WhatsAppInteractiveMessage;
    let turn = 0;
    const reply = (body: string) => ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId: "request-" + ++turn, providerMessageId: "request-" + turn, fromPhoneNumber: phone,
        channelRoute: alertRoute, body, messageType: "text", rawPayload: {} },
      privateTurnsEnabled: true, conversationPlanner: mockConversationPlanner,
    });
    if (typeof input === "string") {
      let review = await reply("Remind me in ten minutes to drink water.");
      if (input !== "review" && input !== "expired") {
        await reply("Confirm reminder");
        review = await reply(input === "stop" ? "Stop everything" : "Show my reminders");
        if (input !== "reminders" && input !== "stop") review = await reply("Reminder 1");
        if (input === "replaced") await reply("Show my reminders");
        if (input === "changed") {
          const actor = { context: canonicalEntryFromVerifiedRoute(alertRoute, phone)!, routeId: alertRoute.routeId, now: new Date().toISOString() };
          const [saved] = await listReminders(db, actor);
          await pauseReminder(db, actor, { reminderId: saved.id, expectedVersion: saved.version, requestId: "pause-elsewhere" });
        }
      }
      interactive = (review.outboundMessage?.rawPayload as { interactive: WhatsAppInteractiveMessage }).interactive;
      if (input === "expired") await db.execute("UPDATE platform_pending_confirmations SET expires_at='2000-01-01T00:00:00.000Z'");
    } else interactive = input;
    await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
      commandType: "whatsapp_send", aggregateType, aggregateId: phone,
      payload: { sourceEventId,
        message: { toPhoneNumber: input === "wrongOwner" ? "+2348000000047" : phone,
          ...(typeof input === "string" ? { channelAddress: { routeId: alertRoute.routeId, businessAccountId: alertRoute.accountId, phoneNumberId: alertRoute.addressId } } : {}),
          messageType: "interactive", body: interactive.body, interactive } },
      idempotencyKey: "source-event:whatsapp_response:0", orderingSequence: 0, provider: provider.name,
    });
    const handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: provider, paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true });
    for (let pass = 0; pass < 4; pass += 1) await runDurableWorkerOnce(db, handlers);
    if (input === "reminders" || input === "stop" || input === "actions") {
      const label = input === "actions" ? "Pause reminder" : "Reminder 1";
      assert.ok(sent[1]?.text.body.includes("- " + label), sent[1]?.text.body);
      const result = await reply(label);
      if (input !== "actions") assert.match(result.outboundMessage!.body!, /drink water/i);
      else assert.equal((await db.queryOne<{state: string}>("SELECT state FROM neo_tasks"))?.state, "paused");
    }
    return sent;
  } finally {
    globalThis.fetch = original;
    await db.close();
  }
}

test("rejected buttons are answered once with the same words and choices, and no controls", async () => {
  const sent = await send(buttons, [{ status: 400, code: 131009 }]);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.type, "text");
  assert.equal(sent[1]!.text.body, "I couldn't show tap options here.\n\nTap to confirm your reminder.\n\n"
    + "Options:\n- Confirm reminder\n- Cancel\n\nTo choose, reply as shown.");
});

test("a rejected list keeps headings, descriptions and footer; a link keeps its address", async () => {
  const list = await send({ type: "list", headerText: "Homes", body: "Pick one.", footerText: "Yearly rent", buttonText: "View",
    sections: [{ title: "Karsana", rows: [{ id: "1 bedroom", title: "1 bedroom", description: "₦3,000,000" }] }] },
  [{ status: 400, code: 131051 }]);
  assert.match(list[1]!.text.body, /Homes\n\nPick one\.\n\nOptions:\nKarsana\n- 1 bedroom: ₦3,000,000\n\nYearly rent/);
  const link = await send({ type: "cta_url", body: "Review your listing.", buttonText: "Review", url: "https://example.com/sell" },
    [{ status: 400, code: 100 }]);
  assert.match(link[1]!.text.body, /Review your listing\.\n\nReview: https:\/\/example\.com\/sell$/);
});

test("no fallback when the outcome is unknown or the rejection is not about the message shape", async () => {
  for (const answer of ["timeout" as const, { status: 500, code: 131009 },
    { status: 502, code: 131009 }, { status: 503, code: 131009 }, { status: 504, code: 131009 }, { status: 400, code: 131047 },
    { status: 400, code: 131026 }, { status: 401, code: 190 }, { status: 429, code: 130429 }]) {
    const sent = await send(buttons, Array.from({ length: 8 }, () => answer));
    assert.deepEqual(sent.map((message) => message.type), sent.map(() => "interactive"), JSON.stringify(answer));
  }
});

test("only a reply to a customer message falls back, and a rejected fallback is not repeated", async () => {
  assert.equal((await send(buttons, [{ status: 400, code: 131009 }], { aggregateType: "notice" })).length, 1);
  assert.equal((await send(buttons, [{ status: 400, code: 131009 }], { sourceEventId: "" })).length, 1);
  assert.equal((await send(buttons, [{ status: 400, code: 131009 }, { status: 400, code: 131009 }])).length, 2);
});

test("a rejected product card is not retold, because its products cannot be named here", async () => {
  assert.equal((await send({ type: "product", catalogId: "c", productRetailerId: "p" } as WhatsAppInteractiveMessage,
    [{ status: 400, code: 131009 }])).length, 1);
});

test("only a choice that works when typed is listed", async () => {
  const some = await send({ type: "button", body: "Review this.", buttons: [
    { id: "confirm_publication:secret-token", title: "Confirm publish" }, { id: "Cancel", title: "Cancel" }] },
  [{ status: 400, code: 131009 }]);
  assert.match(some[1]!.text.body, /Options:\n- Cancel\n\nTo choose, reply as shown\. Some actions need a tap and are not listed\./);
  assert.doesNotMatch(some[1]!.text.body, /Confirm publish|secret-token/);
  const none = await send({ type: "button", body: "Review this.", buttons: [{ id: "publish:secret-token", title: "Publish" }] },
    [{ status: 400, code: 131009 }]);
  assert.match(none[1]!.text.body, /Those actions need a tap, so tell me in words/);
  assert.doesNotMatch(none[1]!.text.body, /Options|secret-token/);
});

test("a fallback with an unknown outcome is not sent again", async () => {
  const sent = await send(buttons, [{ status: 400, code: 131009 }, "timeout"]);
  assert.deepEqual(sent.map((message) => message.type), ["interactive", "text"]);
});

test("a rejected reminder review offers only current typed choices and never exposes callback IDs", async () => {
  const titles = ["Confirm reminder", "Change time", "Cancel"];
  const sent = await send("review", [{ status: 400, code: 131009 }]);
  assert.equal(sent.length, 2);
  const buttons = sent[0]!.interactive.action.buttons;
  assert.deepEqual(buttons.map((b: { reply: { title: string } }) => b.reply.title), titles);
  for (const [i, button] of buttons.entries()) assert.match(button.reply.id, new RegExp("^rt:[a-f0-9-]+:" + i + "$"));
  assert.match(sent[1]!.text.body, /Options:\n- Confirm reminder\n- Change time\n- Cancel/);
  assert.doesNotMatch(sent[1]!.text.body, /rt:|need a tap/);
  assert.match(sent[0]!.interactive.body.text, /Confirm reminder/);
  const expired = await send("expired", [{ status: 400, code: 131009 }]);
  assert.match(expired[1]!.text.body, /Show pending reminders/);
  assert.doesNotMatch(expired[1]!.text.body, /rt:|Confirm reminder|Change time|drink water/);
});

test("rejected reminder menus list usable typed actions only for the current reminder", async () => {
  for (const menu of ["reminders", "stop", "actions", "changed", "replaced", "wrongOwner"] as const) {
    const sent = await send(menu, [{ status: 400, code: 131009 }]);
    assert.deepEqual(sent.map(m => m.type), ["interactive", "text"]);
    const body = sent[1]!.text.body;
    assert.doesNotMatch(body, /rt:|need a tap/);
    if (menu === "stop") assert.match(body, /^Nothing stopped yet\..*Your reminders.*- Reminder 1/s);
    if (menu === "actions") assert.match(body, /Done.*Snooze 15 mins.*Reschedule.*Pause reminder.*Cancel reminder/s);
    if (menu === "changed" || menu === "replaced" || menu === "wrongOwner") {
      assert.match(body, /Show my reminders/);
      assert.doesNotMatch(body, /drink water|Pause reminder|Cancel reminder/i);
    }
  }
});

test("a queued reminder reply and its text copy say which reminders they are about, and WhatsApp is never told", async () => {
  const db = openTestDatabase();
  const original = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (_url, init) => {
    sent.push(await new Response(init?.body).text());
    return sent.length === 1 ? new Response(JSON.stringify({ error: { message: "Rejected", code: 131009 } }), { status: 400, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await runMigrations(db);
    const provider = createMetaWhatsAppProvider({ appSecret: "secret", accessToken: "token", phoneNumberId: "phone" });
    await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId: "request-1", providerMessageId: "request-1", fromPhoneNumber: phone, channelRoute: alertRoute,
        body: "Remind me in ten minutes to drink water.", messageType: "text", rawPayload: {} },
      privateTurnsEnabled: true, conversationPlanner: mockConversationPlanner, provider: createOutboxWhatsAppProvider(db, provider, { sourceEventId: "request-1", aggregateId: `${alertRoute.routeId}:${phone}`, traceId: "reminder-links" }),
    });
    const handlers = createRuntimeWorkerHandlers(db, { whatsappProvider: provider, paymentProvider: mockPaymentProvider,
      logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
      whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true });
    for (let pass = 0; pass < 4; pass += 1) await runDurableWorkerOnce(db, handlers);
    const question = (await db.queryOne<{ id: string }>("SELECT id FROM platform_pending_confirmations WHERE domain = 'reminder-chat'"))!.id;
    const kept = await db.query<{ reminders: unknown }>(
      "SELECT canonical_payload_json::jsonb #> '{message,reminders}' AS reminders FROM outbox_commands WHERE command_type = 'whatsapp_send' ORDER BY ordering_sequence");
    assert.deepEqual(kept.map(({ reminders }) => reminders), [{ on: [], made: [question] }, { on: [], made: [question] }]);
    assert.equal(sent.length, 2);
    for (const body of sent) assert.doesNotMatch(body, /"(?:reminders|made)"/);
  } finally {
    globalThis.fetch = original;
    await db.close();
  }
});
