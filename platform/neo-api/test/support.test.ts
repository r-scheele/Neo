import assert from "node:assert/strict";
import test from "node:test";

import { auditLogsForEntity } from "../src/shared/audit";
import { createUser } from "../src/commerce/commerce";
import { openDatabase, openTestDatabase, runMigrations } from "../src/shared/db";
import {
  assignSupportCase,
  getSupportCase,
  isHumanSupportRequest,
  openSupportCase,
  openSupportCaseForSession,
  resumeSupportCase,
  supportCaseEvents,
  supportCasesForQueue,
  supportSlaDueAt,
} from "../src/shared/support";

test("support cases pause automation, preserve a resume checkpoint, enforce ownership, and resume explicitly", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const buyer = await createUser(db, { phoneNumber: "+2348000000401", roles: ["buyer"] });
    const firstAdmin = await createUser(db, { phoneNumber: "+2348000000402", roles: ["support_admin"] });
    const secondAdmin = await createUser(db, { phoneNumber: "+2348000000403", roles: ["support_admin"] });
    const sessionId = "support-session-1";
    const openedAt = "2026-07-15T08:00:00.000Z";
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery', 'buyer_discovery_results', $4, $5, $6, $7, 4, 1, 'active')`,
      [sessionId, buyer.id, buyer.phoneNumber, JSON.stringify({ selectedVariantId: "variant-1" }), openedAt, openedAt, `whatsapp:${buyer.phoneNumber}`],
    );
    await db.execute(
      `INSERT INTO message_events (
        id, chat_session_id, provider, direction, provider_message_id, message_type, body, media_url,
        parsed_intent, ai_response_id, raw_payload, created_at
      ) VALUES ($1, $2, 'mock', 'inbound', $3, 'text', $4, NULL, 'unknown', NULL, '{}', $5)`,
      ["support-message-1", sessionId, "support-provider-message-1", "I need a human", openedAt],
    );

    const opened = await openSupportCase(db, {
      chatSessionId: sessionId,
      requesterUserId: buyer.id,
      reason: "User requested a human support agent",
      severity: "normal",
      messageEventId: "support-message-1",
      now: openedAt,
    });

    assert.equal(opened.duplicate, false);
    assert.match(opened.supportCase.reference, /^NEO-SUP-[A-F0-9]{10}$/);
    assert.equal(opened.supportCase.status, "open");
    assert.equal(opened.supportCase.automationScope, "conversation");
    assert.equal(opened.supportCase.slaDueAt, "2026-07-15T16:00:00.000Z");
    assert.deepEqual(opened.supportCase.transcriptCheckpoint, {
      firstMessageId: "support-message-1",
      lastMessageId: "support-message-1",
      messageCount: 1,
      capturedAt: openedAt,
    });
    assert.deepEqual(opened.supportCase.resumeState, {
      roleContext: "buyer",
      currentIntent: "buyer_discovery",
      state: "buyer_discovery_results",
      metadata: { selectedVariantId: "variant-1" },
      stateVersion: 4,
    });
    assert.equal((await db.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = $1", [sessionId]))?.automation_status, "paused");

    const duplicate = await openSupportCase(db, {
      chatSessionId: sessionId,
      requesterUserId: buyer.id,
      reason: "Repeated support request",
      severity: "urgent",
      messageEventId: "support-message-1",
      now: openedAt,
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.supportCase.id, opened.supportCase.id);
    assert.equal((await supportCaseEvents(db, opened.supportCase.id)).length, 2);
    const replayedMessage = await openSupportCase(db, {
      chatSessionId: sessionId,
      requesterUserId: buyer.id,
      reason: "Repeated provider delivery",
      messageEventId: "support-message-1",
      now: openedAt,
    });
    assert.equal(replayedMessage.duplicate, true);
    assert.equal((await supportCaseEvents(db, opened.supportCase.id)).length, 2);
    assert.equal((await supportCasesForQueue(db))[0]?.id, opened.supportCase.id);

    const assigned = await assignSupportCase(db, {
      supportCaseId: opened.supportCase.id,
      adminUserId: firstAdmin.id,
      actor: { actorType: "admin", actorId: firstAdmin.id },
      now: "2026-07-15T08:05:00.000Z",
    });
    assert.equal(assigned.status, "assigned");
    assert.equal(assigned.assignedAdminUserId, firstAdmin.id);
    await assert.rejects(
      assignSupportCase(db, {
        supportCaseId: opened.supportCase.id,
        adminUserId: secondAdmin.id,
        actor: { actorType: "admin", actorId: secondAdmin.id },
      }),
      /already owned by another admin/,
    );
    await assert.rejects(
      resumeSupportCase(db, {
        supportCaseId: opened.supportCase.id,
        adminUserId: secondAdmin.id,
        actor: { actorType: "admin", actorId: secondAdmin.id },
        notes: "Resolved",
      }),
      /Claim this support case/,
    );

    const resumed = await resumeSupportCase(db, {
      supportCaseId: opened.supportCase.id,
      adminUserId: firstAdmin.id,
      actor: { actorType: "admin", actorId: firstAdmin.id },
      notes: "Buyer confirmed that automation can continue.",
      now: "2026-07-15T08:10:00.000Z",
    });
    assert.equal(resumed.status, "closed");
    assert.equal(resumed.resolutionNotes, "Buyer confirmed that automation can continue.");
    assert.equal(await openSupportCaseForSession(db, sessionId), undefined);
    assert.equal((await db.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = $1", [sessionId]))?.automation_status, "active");
    assert.deepEqual((await supportCaseEvents(db, resumed.id)).map((event) => event.eventType), ["opened", "message_received", "assigned", "resumed"]);
    assert.deepEqual((await auditLogsForEntity(db, "support_case", resumed.id)).map((audit) => audit.action), ["support_case.opened", "support_case.assigned", "support_case.resumed"]);
    assert.equal((await getSupportCase(db, resumed.id)).closedAt, "2026-07-15T08:10:00.000Z");
  } finally {
    await db.close();
  }
});

test("support automation scope escalates safely without blocking unrelated work", async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const buyer = await createUser(db, { phoneNumber: "+2348000000411", roles: ["buyer"] });
    const sessionId = "support-session-scoped";
    await db.execute(
      `INSERT INTO chat_sessions (
        id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status
      ) VALUES ($1, 'whatsapp', $2, $3, 'buyer', 'buyer_discovery', 'buyer_discovery_results', '{}',
        $4, $4, $5, 1, 1, 'active')`,
      [sessionId, buyer.id, buyer.phoneNumber, "2026-07-15T08:00:00.000Z", `whatsapp:${buyer.phoneNumber}`],
    );

    const ordinary = await openSupportCase(db, {
      chatSessionId: sessionId,
      requesterUserId: buyer.id,
      reason: "Buyer asked for routine help",
      automationScope: "none",
      now: "2026-07-15T08:00:00.000Z",
    });
    assert.equal(ordinary.supportCase.automationScope, "none");
    assert.equal((await db.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = $1", [sessionId]))?.automation_status, "active");

    const subject = await openSupportCase(db, {
      chatSessionId: sessionId,
      requesterUserId: buyer.id,
      reason: "Buyer asked to change one order address",
      automationScope: "subject",
      now: "2026-07-15T08:01:00.000Z",
    });
    assert.equal(subject.duplicate, true);
    assert.equal(subject.supportCase.automationScope, "subject");
    assert.equal((await db.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = $1", [sessionId]))?.automation_status, "active");

    const mandatory = await openSupportCase(db, {
      chatSessionId: sessionId,
      requesterUserId: buyer.id,
      reason: "Mandatory risk review",
      source: "system",
      automationScope: "conversation",
      now: "2026-07-15T08:02:00.000Z",
    });
    assert.equal(mandatory.supportCase.automationScope, "conversation");
    assert.equal((await db.queryOne<{ automation_status: string }>("SELECT automation_status FROM chat_sessions WHERE id = $1", [sessionId]))?.automation_status, "paused");

    const attemptedDowngrade = await openSupportCase(db, {
      chatSessionId: sessionId,
      requesterUserId: buyer.id,
      reason: "Routine follow-up",
      automationScope: "none",
      now: "2026-07-15T08:03:00.000Z",
    });
    assert.equal(attemptedDowngrade.supportCase.automationScope, "conversation");
    assert.deepEqual(
      (await supportCaseEvents(db, ordinary.supportCase.id)).map((event) => event.eventType),
      ["opened", "scope_changed", "scope_changed"],
    );
    assert.deepEqual(
      (await auditLogsForEntity(db, "support_case", ordinary.supportCase.id)).map((audit) => audit.action),
      ["support_case.opened", "support_case.scope_changed", "support_case.scope_changed"],
    );
  } finally {
    await db.close();
  }
});

const ASKS_FOR_A_PERSON = [
  "Show me the customer care number",
  "Please let me speak to human support",
  "Transfer to live support",
  "I need human support",
  "Please let me speak to a human support agent",
  "Please let me speak to someone",
  "Can I talk to a real person?",
  "human please",
  "Customer care",
  "I want customer care",
  "connect me to support",
  "Transfer me to an agent now",
  "this is useless, get me a human",
  "I need to talk to somebody about my refund",
  "Abeg make I yarn with person",
  "I wan talk to person",
  "abeg connect me with human being",
  "How do I contact customer care?",
  "give me your customer care number",
  "put me through to a human being please",
  "can you hand me over to your team",
  "escalate this to support",
  "Is it possible to speak with a representative",
  "I don't want to talk to a bot, I want to talk to a person",
  "I’d like to speak to your manager",
  "talk to support",
  "live agent",
  "why won't you let me talk to a person",
  "Let me chat with someone from your team",
  "call support for me? no wait I want to speak to someone who can help",
  "I need a person please",
  "speak to someone in your office",
  "talk to someone at Neo",
  "I want to talk to somebody about the house I paid for",
  "connect me with support for this order",
  "I want to talk to someone on this chat",
  "get me a person!",
];
const ONLY_MENTIONS_ONE = [
  "What is the customer care number for GTBank?",
  "Save the support number of my internet provider",
  "I need proper support for my back",
  "Get a chair with real support",
  "Support, comfort and style",
  "I want a bra with good support, size 36",
  "My customers want fast delivery, customer service, and low prices",
  "I need customer support for my shop",
  "I need a customer care rep to manage my shop",
  "call your agent in Lekki to show me the house",
  "I want the agent in charge of this flat",
  "Can I speak to the agent?",
  "Any human rights lawyer in Abuja?",
  "I need your people to deliver my order today",
  "connect me with someone in Lagos who rents generators",
  "How do I speak to a human at my bank?",
  "I want to talk to a person I like",
  "Report this listing",
  "call someone to fix my AC",
  "Get someone to clean my house",
  "get me a real human hair wig",
  "give me the number for the landlord",
  "I need GTBank customer care number",
  "Is there a support group for new mums?",
  "is there any person selling fuel near me",
  "can someone explain how rent works",
  "Show me books about how to talk to people",
  "Tell my customers I need support",
  "I am a customer service representative",
  "I want to work on your team",
  "Who is your manager?",
  "What does your support team do?",
  "can I get a human skeleton model for class",
  "Mention one person on the team",
  "a gift for a person who likes football",
  "I need human hair, 18 inches",
  "Are you a human?",
  "Am I talking to a real person?",
  "Find a two bedroom for one person",
  "I don't want to talk to a person",
  "Remind me to call customer care tomorrow",
  "Remind me to speak to someone at the bank by 5",
  "I need a customer care job",
  "She wants to speak to someone",
  "connect me to the seller",
  "I want to talk to someone who sells generators",
  "Help me write a message to my manager",
  "who is the best person on your team",
  "I need back support belt",
  "Rice for 50 people",
  "No person fit do am",
  "someone stole my phone yesterday",
  "human resources manager cv",
  "how do I talk to people better",
  "the agent said the house is taken",
  "I do not need a human agent",
  "I need a person to fix my sink",
  "what does your team do",
  "speak to me in Yoruba",
  "call me Ada",
  "Show me shoes",
  "Translate 'can I talk to a human' into French",
  "Make this sound polite: I want to speak to your supervisor",
  "A customer asked me to let her speak to a real person",
  "I need to talk to someone at the bank",
  "I already talked to an agent",
  "I need to speak to someone at the estate agency",
  "I was talking to an agent yesterday",
  "I already talk to your customer care",
  "I need a person, someone to carry load",
  "I want to speak with the person in charge of the shop on Allen",
  "I want to talk to someone from MTN",
  "I need to talk to support at my bank",
  "Who be the customer care for Jumia?",
  "I need a person to fix my sink today",
  "find person for my shop",
];

test("support request recognition and SLA deadlines are deterministic", () => {
  for (const body of ASKS_FOR_A_PERSON) assert.equal(isHumanSupportRequest(body), true, body);
  for (const body of ONLY_MENTIONS_ONE) assert.equal(isHumanSupportRequest(body), false, body);
  // Repeated words must not make the check slow: it runs on every message.
  for (const words of ["this ", "my this ", "the your neo ", "real human support ", "someone from your "]) {
    const started = performance.now();
    isHumanSupportRequest("talk " + words.repeat(4096 / words.length) + "x");
    assert.ok(performance.now() - started < 500, words);
  }
  const now = new Date("2026-07-15T08:00:00.000Z");
  assert.equal(supportSlaDueAt("urgent", now), "2026-07-15T08:30:00.000Z");
  assert.equal(supportSlaDueAt("high", now), "2026-07-15T10:00:00.000Z");
  assert.equal(supportSlaDueAt("low", now), "2026-07-16T08:00:00.000Z");
});
