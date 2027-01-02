import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import type { ConversationPlan, ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";

const channelRoute = { tenantId: "neo", routeId: "commerce-primary", domain: "commerce", environment: "test", enabled: true, channel: "whatsapp" } as ChannelRoute;
const correction = "Actually, forget Abuja. The trip is to Calabar.";
/** As long as a WhatsApp message can be, with the correction at the very end. */
const message = `Help me plan a trip to Abuja. ${"We like walking, music and good food. ".repeat(120)}`.slice(0, 4_096 - correction.length - 1) + ` ${correction}`;

test("a correction at the end of the longest message reaches every model that answers it", async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  assert.equal(message.length, 4_096);
  let seen: Record<string, string | undefined> = {};
  const answer = (from: string, body: string | undefined) => { seen[from] = body; return `${body?.endsWith(correction) ? "Calabar" : "Abuja"}, says the ${from}.`; };
  const planner = (assisted: boolean): ConversationPlanner => ({
    ...mockConversationPlanner,
    plan: async (input: Parameters<ConversationPlanner["plan"]>[0]) => {
      seen.planner = input.body;
      return { ...await mockConversationPlanner.plan(input), intent: "unknown" as const, conversationalAct: "chat" as const, confidence: 0.9 } as unknown as ConversationPlan;
    },
    assist: async (turn) => {
      const reply = answer("assistant", turn.message);
      return assisted ? { reply, toolsUsed: [], sourceUrls: [], latencyMs: 1 } : undefined;
    },
    converse: async (input) => answer("writer", input.body),
    checkReply: async (input) => { seen.checker = input.body; return { grounded: true, violations: [] }; },
  });
  for (const assisted of [true, false]) {
    seen = {};
    const eventId = randomUUID();
    const { outboundMessage } = await ingestWhatsAppWebhook(db, {
      verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: assisted ? "+2348022299981" : "+2348022299982", channelRoute, body: message, messageType: "text", rawPayload: {} },
      conversationPlanner: planner(assisted), privateTurnsEnabled: true, commerceEnabled: true, assistantToolsEnabled: true,
    });
    assert.equal(outboundMessage?.body, `Calabar, says the ${assisted ? "assistant" : "writer"}.`);
    assert.deepEqual(seen, { planner: message, assistant: message, ...(assisted ? {} : { writer: message, checker: message }) });
  }
  // With a code at the end, the assistant is skipped as before. The writer and the checker cut it in their own payloads.
  seen = {};
  const withCode = message.slice(0, 2_000) + " Your verification code is 482103";
  const eventId = randomUUID();
  await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: "+2348022299983", channelRoute, body: withCode, messageType: "text", rawPayload: {} },
    conversationPlanner: planner(true), privateTurnsEnabled: true, commerceEnabled: true, assistantToolsEnabled: true,
  });
  assert.deepEqual(seen, { planner: withCode, writer: withCode, checker: withCode });
});
