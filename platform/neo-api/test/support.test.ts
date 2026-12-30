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
  supportQueueItems,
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

test("support queue batches cases without sharing checkpoints or losing empty transcripts", async (t) => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    assert.deepEqual(await supportQueueItems(db), []);
    const buyer = await createUser(db, { phoneNumber: "+2348000000421", roles: ["buyer"] });
    const first = "2026-07-15T08:00:00.000Z";
    const second = "2026-07-15T09:00:00.000Z";
    await db.execute(
      `INSERT INTO chat_sessions (id, channel, user_id, phone_number, role_context, current_intent, state, metadata_json,
        started_at, last_message_at, conversation_identity, state_version, state_schema_version, automation_status)
       VALUES ('chat', 'whatsapp', $1, $2, 'buyer', 'buyer_discovery', 'buyer_discovery_results', '{}', $3, $3, $4, 1, 1, 'active')`,
      [buyer.id, buyer.phoneNumber, first, `whatsapp:${buyer.phoneNumber}`],
    );
    const input = { chatSessionId: "chat", requesterUserId: buyer.id, reason: "Delivery help" };
    const earlier = await openSupportCase(db, { ...input, now: first });
    await db.execute("UPDATE support_cases SET status = 'closed' WHERE id = $1", [earlier.supportCase.id]);
    await db.execute(
      `INSERT INTO message_events (id, chat_session_id, provider, direction, provider_message_id, message_type, body, raw_payload, created_at)
       SELECT 'm' || n, 'chat', 'mock', 'inbound', 'p' || n, 'text', NULL, '{}', $1 FROM generate_series(10, 30) n`,
      [second],
    );
    const later = await openSupportCase(db, { ...input, now: second });
    const reads = t.mock.method(db, "query");
    const items = await supportQueueItems(db);
    assert.equal(reads.mock.callCount(), 2);
    assert.deepEqual(items.map((item) => item.supportCase.id), [later.supportCase.id, earlier.supportCase.id]);
    assert.equal(items[0].requesterPhone, buyer.phoneNumber);
    assert.deepEqual(items[0].messages, Array.from({ length: 20 }, (_, i) => ({
      id: `m${11 + i}`, direction: "inbound", body: undefined, createdAt: second,
    })));
    assert.deepEqual(items[1].messages, []);
  } finally {
    await db.close();
  }
});

test("support request recognition and SLA deadlines are deterministic", () => {
  assert.equal(isHumanSupportRequest("Please let me speak to someone"), true);
  assert.equal(isHumanSupportRequest("Show me shoes"), false);
  const now = new Date("2026-07-15T08:00:00.000Z");
  assert.equal(supportSlaDueAt("urgent", now), "2026-07-15T08:30:00.000Z");
  assert.equal(supportSlaDueAt("high", now), "2026-07-15T10:00:00.000Z");
  assert.equal(supportSlaDueAt("low", now), "2026-07-16T08:00:00.000Z");
});
