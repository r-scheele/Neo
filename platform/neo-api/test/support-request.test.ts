// A support case opens when somebody asks to reach a person, and not because a message has the word "person" in it.
import "./support/block-network";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { ingestWhatsAppWebhook, mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createUser } from "../src/commerce/commerce";
import { openTestDatabase, runMigrations } from "../src/shared/db";
import { assignSupportCase, openSupportCase } from "../src/shared/support";
import type { ConversationPlanner } from "../src/shared/commerce-conversation-contracts";
import { seedExistingSeller } from "./support/existing-seller";
import { alertRoute } from "./neo-demand-receipt-fixture";

const db = openTestDatabase();
before(async () => { await runMigrations(db); });
after(async () => { await db.close(); });

type Plan = Awaited<ReturnType<ConversationPlanner["plan"]>>;
const SCREENSHOT = "Mention one person on the team";
const chat: Plan = {
  intent: "unknown", roleContext: "unknown", confidence: 0.9, replyMode: "text", action: "none", selectionIndex: 0, needsClarification: false,
  clarificationQuestion: "", language: "en-NG", reason: "general talk", conversationalAct: "chat", intents: [{ type: "general_conversation", confidence: 0.9 }], requiredTools: [],
};
const asksForSupport: Plan = {
  ...chat, conversationalAct: "none", reason: "asks for a person", intents: [{ type: "human_support_request", confidence: 0.9 }], requiredTools: ["request_human_support"],
  requiresConfirmation: false, confirmationProvided: false,
  semanticDelta: { schemaVersion: "neo-semantic-turn-delta-v2", dialogueActs: ["request_support"], goal: { operation: "start", type: "human_support_escalation" },
    constraints: [], reference: { type: "active_goal" }, clarification: "proceed" },
};
const down = () => { throw new Error("planner is down"); };

let last = 2348011130000;
const newPhone = () => `+${++last}`;
async function send(phone: string, body: string, plan: () => Plan) {
  const eventId = randomUUID();
  let planned = 0;
  const result = await ingestWhatsAppWebhook(db, {
    verifiedEvent: { eventId, providerMessageId: eventId, fromPhoneNumber: phone, channelRoute: alertRoute, messageType: "text", body, rawPayload: {} },
    conversationPlanner: { ...mockConversationPlanner, plan: () => { planned += 1; return plan(); } },
    assistantDialoguePolicyEnabled: true, assistantGroundedResponseEnabled: true, identityHashSecret: "support-request-test-secret-0123456789", privateTurnsEnabled: true, savedRequestsEnabled: true,
  });
  return { planned, reply: result.outboundMessage?.body ?? "", supportCase: result.supportCase, session: result.session };
}
const cases = async (phone: string) => await db.query<{ id: string; status: string; automation_scope: string; reference: string }>(
  `SELECT c.id, c.status, c.automation_scope, c.case_reference AS reference FROM support_cases c JOIN chat_sessions s ON s.id = c.chat_session_id WHERE s.phone_number = $1 ORDER BY c.created_at`, [phone]);

/** What the old rule left behind: a case this person never asked for. */
async function wrongCase(phone: string, state: "open" | "assigned") {
  const { session } = await send(phone, "What can you do?", () => chat);
  const { supportCase } = await openSupportCase(db, { chatSessionId: session.id, requesterUserId: session.userId!, reason: "User requested a human support agent", severity: "normal", source: "whatsapp", automationScope: "none" });
  if (state === "assigned") {
    const admin = await createUser(db, { phoneNumber: newPhone(), roles: ["support_admin"] });
    await assignSupportCase(db, { supportCaseId: supportCase.id, adminUserId: admin.id, actor: { actorType: "admin", actorId: admin.id } });
  }
  return supportCase;
}

test("mentioning a person is ordinary talk: the planner reads it and no case opens", async () => {
  for (const body of [SCREENSHOT, "a gift for a person who likes football", "Are you a human?", "I don't want to talk to a person"]) {
    const phone = newPhone();
    const turn = await send(phone, body, () => chat);
    assert.equal(turn.planned, 1, body);
    assert.deepEqual(await cases(phone), [], body);
    assert.doesNotMatch(turn.reply, /NEO-SUP/, body);
  }
});

test("a request the planner recognises opens a case even when it slips on a fixed field", async () => {
  const slips: Plan[] = [
    asksForSupport,
    { ...asksForSupport, requiredTools: [] },
    { ...asksForSupport, semanticDelta: { ...asksForSupport.semanticDelta!, dialogueActs: ["ask", "request_support"], reference: undefined } },
  ];
  for (const plan of slips) {
    const phone = newPhone();
    const turn = await send(phone, "Abeg who fit settle this matter for me?", () => plan);
    assert.ok(turn.supportCase);
    assert.equal((await cases(phone))[0]?.automation_scope, "none");
    assert.match(turn.reply, new RegExp(turn.supportCase.reference));
  }
});

test("a planner that still has a question to ask opens no case", async () => {
  const phone = newPhone();
  const unsure: Plan = { ...asksForSupport, semanticDelta: { ...asksForSupport.semanticDelta!, clarification: "ask_one_targeted_question" } };
  await send(phone, "Can you help or do I need someone else?", () => unsure);
  assert.deepEqual(await cases(phone), []);
});

for (const state of ["open", "assigned"] as const) {
  test(`a wrong case that is ${state} lets the person carry on, and is never closed or lost`, async () => {
    const phone = newPhone();
    const wrong = await wrongCase(phone, state);
    for (const body of ["I didn't ask for a person", SCREENSHOT, "I need a gift for a person who likes football"]) {
      const turn = await send(phone, body, () => chat);
      assert.equal(turn.planned, 1, body);
      assert.doesNotMatch(turn.reply, /NEO-SUP/, body);
    }
    // Words only the planner understands, then the exact words Neo tells people to send. Both reach the same case.
    for (const body of ["Abeg who fit settle this matter for me?", "talk to support"]) {
      const turn = await send(phone, body, () => asksForSupport);
      assert.equal(turn.supportCase?.id, wrong.id, body);
      assert.match(turn.reply, new RegExp(wrong.reference), body);
    }
    assert.deepEqual((await cases(phone)).map(({ id, status }) => ({ id, status })), [{ id: wrong.id, status: state }]);
  });
}

test("when the planner is down Neo says how to reach a person, and those words work", async () => {
  for (const state of [undefined, "open", "assigned"] as const) {
    const phone = newPhone();
    if (state) await wrongCase(phone, state);
    const before = (await cases(phone)).length;
    const unread = await send(phone, "Biko jikọọ m na onye ọrụ Neo", down);
    assert.match(unread.reply, /talk to support/);
    assert.equal((await cases(phone)).length, before);
    const words = /"(talk to support)"/.exec(unread.reply)![1]!;
    for (const typed of [words, "Talk to Support", "please talk to support."]) {
      const asked = await send(phone, typed, down);
      assert.equal(asked.planned, 0, typed);
      assert.match(asked.reply, /NEO-SUP/, typed);
      assert.equal((await cases(phone)).length, 1, typed);
    }
  }
});

test("a shop name is still a name, unless the owner asks for a person", async () => {
  const phone = newPhone();
  await seedExistingSeller(db, phone);
  const sellerPlan = (): Plan => ({ ...chat, intent: "seller_registration", roleContext: "seller" });
  assert.match((await send(phone, "Name shop", sellerPlan)).reply, /Send the new name/);
  // The owner asks in words only the planner understands, then in words that need no model.
  for (const [body, plan] of [["Abeg who fit settle this matter for me?", () => asksForSupport], ["I need a person please", down]] as const) {
    assert.match((await send(phone, body, plan)).reply, /NEO-SUP/, body);
  }
  // Whatever else the planner makes of a name, and when it is down, the name is taken as typed.
  for (const plan of [() => chat, down]) assert.match((await send(phone, "Human Hair by Ada", plan)).reply, /to Human Hair by Ada/);
});

test("a saved request waiting for details uses no model, so its reply says how to reach a person", async () => {
  const phone = newPhone();
  const waiting = (turn: Awaited<ReturnType<typeof send>>) => Boolean((turn.session.metadata as { savedRequestPrompt?: string }).savedRequestPrompt);
  assert.ok(waiting(await send(phone, "Save request: shoes", down)));
  // Twice: the first answer leaves the request waiting in another state, which has to say it too.
  for (let times = 0; times < 2; times += 1) {
    const unread = await send(phone, "Abeg who fit settle this matter for me?", () => asksForSupport);
    assert.equal(unread.planned, 0);
    assert.ok(waiting(unread));
    assert.match(unread.reply, /send "talk to support"/);
    assert.deepEqual(await cases(phone), []);
  }
  assert.match((await send(phone, "talk to support", down)).reply, /NEO-SUP/);

  // A first message with a condition Neo cannot save waits with no request behind it.
  const other = newPhone();
  assert.ok(waiting(await send(other, "Save request: shoes, with red laces", down)));
  assert.match((await send(other, "Abeg who fit settle this matter for me?", () => asksForSupport)).reply, /send "talk to support"/);

  // The waiting question ran out.
  const late = newPhone();
  const { session } = await send(late, "Save request: shoes", down);
  await db.execute("DELETE FROM neo_demand_reviews WHERE id = $1", [(session.metadata as { savedRequestPrompt?: string }).savedRequestPrompt]);
  const closed = await send(late, "Abeg who fit settle this matter for me?", () => asksForSupport);
  assert.match(closed.reply, /That prompt has closed.*send "talk to support"/);
});

test("a chat held for staff stays held", async () => {
  const phone = newPhone();
  const { session } = await send(phone, "What can you do?", () => chat);
  const { supportCase } = await openSupportCase(db, { chatSessionId: session.id, requesterUserId: session.userId!, reason: "Safety review", severity: "urgent", source: "admin", automationScope: "conversation" });
  const turn = await send(phone, SCREENSHOT, () => chat);
  assert.equal(turn.planned, 0);
  assert.equal(turn.supportCase?.id, supportCase.id);
  assert.equal((await cases(phone))[0]?.automation_scope, "conversation");
});
