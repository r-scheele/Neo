import assert from "node:assert/strict";
import test from "node:test";

import { CHANNEL_OUTCOME_SCHEMA_VERSION } from "../src/shared/channel-outcome";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import {
  legacySupportChannelAdapter,
  supportChannelAdapter,
  supportChannelOutcomeParity,
  validateSupportChannelOutcome,
  type SupportChannelAdapter,
} from "../src/shared/support-channel-adapter";
import type { SupportCaseRecord } from "../src/shared/support";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

test("support adapter preserves legacy buyer, seller, subject, and conversation-hold outcomes", () => {
  for (const automationScope of ["none", "subject", "conversation"] as const) {
    for (const roleContext of ["buyer", "seller"]) {
      const parity = supportChannelOutcomeParity(
        supportChannelAdapter,
        legacySupportChannelAdapter,
        {
          supportCase: supportCaseFixture(automationScope),
          state: "order_tracking_empty",
          roleContext,
          orderNumber: "NEO-ORDER-1",
          ...(automationScope === "subject" ? { subjectType: "report_delay" as const } : {}),
        },
      );
      assert.equal(parity.length, 2);
      assert.equal(parity.every((result) => result.parity), true);
    }
  }

  const opened = supportChannelAdapter.opened({
    supportCase: supportCaseFixture("none"),
    state: "buyer_discovery_search",
    roleContext: "buyer",
    duplicate: false,
  });
  assert.equal(opened.version, CHANNEL_OUTCOME_SCHEMA_VERSION);
  assert.doesNotThrow(() => validateSupportChannelOutcome(opened));
  assert.deepEqual(opened.actions.map((action) => action.title), ["Track order", "Shop products", "Support status"]);
});

test("support route switch preserves the visible state, effects, and recovery surface", async () => {
  const current = await executeSupportRoute(supportChannelAdapter);
  const fallback = await executeSupportRoute(legacySupportChannelAdapter);
  assert.deepEqual(
    { ...current, body: normalizeSupportReference(current.body) },
    { ...fallback, body: normalizeSupportReference(fallback.body) },
  );
  assert.equal(current.state, "new");
  assert.equal(current.supportCases, 1);
  assert.deepEqual(current.buttonTitles, ["Track order", "Shop products", "Support status"]);
});

async function executeSupportRoute(adapter: SupportChannelAdapter): Promise<{
  state: string;
  body: string;
  buttonTitles: string[];
  supportCases: number;
}> {
  return await withDatabase(async (db) => {
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: {
        eventId: `support-adapter-${adapter.version}`,
        providerMessageId: `support-adapter-message-${adapter.version}`,
        fromPhoneNumber: "+2348012300002",
        messageType: "text",
        body: "Please let me speak to a human support agent",
        rawPayload: { type: "text" },
      },
      identityHashSecret: "support-channel-adapter-test-key",
      supportChannelAdapter: adapter,
    });
    const interactive = result.outboundMessage?.rawPayload as {
      interactive?: { buttons?: Array<{ title: string }> };
    } | undefined;
    return {
      state: result.session.state,
      body: result.outboundMessage?.body ?? "",
      buttonTitles: interactive?.interactive?.buttons?.map((button) => button.title) ?? [],
      supportCases: Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM support_cases"))?.count),
    };
  });
}

async function withDatabase<T>(action: (db: AppDatabase) => Promise<T>): Promise<T> {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    return await action(db);
  } finally {
    await db.close();
  }
}

function supportCaseFixture(automationScope: SupportCaseRecord["automationScope"]): SupportCaseRecord {
  return {
    id: "support-case-1",
    reference: "SUP-0001",
    chatSessionId: "session-1",
    requesterUserId: "user-1",
    status: "open",
    reason: "Support requested",
    severity: "normal",
    source: "whatsapp",
    automationScope,
    slaDueAt: "2026-07-28T08:00:00.000Z",
    transcriptCheckpoint: {
      messageCount: 1,
      capturedAt: "2026-07-28T00:00:00.000Z",
    },
    resumeState: {
      roleContext: "buyer",
      state: "order_tracking_empty",
      stateVersion: 1,
    },
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
  };
}

function normalizeSupportReference(body: string): string {
  return body.replace(/SUP-[A-Z0-9-]+/g, "SUP-REFERENCE");
}
