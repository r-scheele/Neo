import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import type { PendingActionRecord, PendingPrivacyDeletionRequestPayload } from "../src/shared/pending-actions";
import {
  legacyPrivacyDeletionChannelAdapter,
  privacyChannelOutcomeParity,
  privacyDeletionChannelAdapter,
  validatePrivacyChannelOutcome,
} from "../src/shared/privacy-channel-adapter";
import type { PrivacyRequestRecord } from "../src/shared/privacy";
import { ingestWhatsAppWebhook } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

test("privacy channel adapter preserves all legacy surfaces and recovery contracts", () => {
  const parity = privacyChannelOutcomeParity(
    privacyDeletionChannelAdapter,
    legacyPrivacyDeletionChannelAdapter,
    { action: pendingActionFixture(), request: privacyRequestFixture() },
  );
  assert.equal(parity.length, 7);
  assert.ok(parity.every((result) => result.parity));
  for (const status of ["pending", "in_review", "fulfilment_blocked", "completed", "rejected"] as const) {
    assert.doesNotThrow(() => validatePrivacyChannelOutcome(privacyDeletionChannelAdapter.status({
      ...privacyRequestFixture(),
      status,
    })));
  }
});

test("privacy route switch has exact surface/state parity and creates no deletion request before confirmation", async () => {
  const current = await executeReviewRoute(privacyDeletionChannelAdapter);
  const fallback = await executeReviewRoute(legacyPrivacyDeletionChannelAdapter);
  assert.deepEqual(current, fallback);
  assert.equal(current.state, "privacy_request_confirmation_pending");
  assert.equal(current.privacyRequests, 0);
  assert.equal(current.openPendingActions, 1);
  assert.deepEqual(current.buttonTitles, ["Confirm request", "Cancel"]);
});

async function executeReviewRoute(adapter: typeof privacyDeletionChannelAdapter): Promise<{
  state: string;
  body?: string;
  buttonTitles: string[];
  privacyRequests: number;
  openPendingActions: number;
}> {
  return await withDatabase(async (db) => {
    const result = await ingestWhatsAppWebhook(db, {
      verifiedEvent: {
        eventId: `privacy-adapter-${adapter.version}`,
        providerMessageId: `privacy-adapter-message-${adapter.version}`,
        fromPhoneNumber: "+2348012300001",
        messageType: "text",
        body: "Delete my Neo data",
        rawPayload: { type: "text" },
      },
      identityHashSecret: "privacy-channel-adapter-test-key",
      privacyChannelAdapter: adapter,
      conversationPlanner: {
        name: "privacy-adapter-test",
        plan() {
          return {
            intent: "privacy_request",
            roleContext: "buyer",
            confidence: 1,
            replyMode: "text",
            action: "none",
            selectionIndex: 0,
            needsClarification: false,
            clarificationQuestion: "",
            language: "en-NG",
            reason: "Exact privacy deletion request.",
            requiredTools: [],
          };
        },
      },
    });
    const interactive = result.outboundMessage?.rawPayload as { interactive?: { buttons?: Array<{ title: string }> } } | undefined;
    return {
      state: result.session.state,
      body: result.outboundMessage?.body,
      buttonTitles: interactive?.interactive?.buttons?.map((button) => button.title) ?? [],
      privacyRequests: Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM privacy_requests"))?.count),
      openPendingActions: Number((await db.queryOne<{ count: number }>(
        "SELECT COUNT(*) AS count FROM pending_actions WHERE action_type = 'request_privacy_deletion' AND status = 'awaiting_confirmation'",
      ))?.count),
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

function pendingActionFixture(): PendingActionRecord<PendingPrivacyDeletionRequestPayload> {
  return {
    id: "privacy-action-1",
    chatSessionId: "session-1",
    actorUserId: "user-1",
    actionType: "request_privacy_deletion",
    status: "awaiting_confirmation",
    payload: {
      userId: "user-1",
      scopeVersion: "neo-privacy-deletion-request-v1",
      expiresAt: "2026-07-29T00:00:00.000Z",
    },
    payloadDigest: "digest-1",
    displayedSummary: "Review deletion",
    expiresAt: "2026-07-29T00:00:00.000Z",
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
  };
}

function privacyRequestFixture(): PrivacyRequestRecord {
  return {
    id: "privacy-request-1",
    userId: "user-1",
    phoneNumber: "+2348012300001",
    requestType: "deletion",
    status: "pending",
    confirmationCode: "NEO-PRIV-TEST",
    requestedAt: "2026-07-28T00:00:00.000Z",
  };
}
