import assert from "node:assert/strict";
import test from "node:test";

import {
  AmbiguousProviderError,
  TransientProviderError,
  enqueueOutboxCommand,
  getOutboxCommand,
  receiveInboxEvent,
  replayOutboxCommand,
  resolveOutboxReconciliation,
  runDurableWorkerOnce,
} from "../src/shared/durable-queue";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createPlatformLifecycleRecorder } from "../src/shared/platform/domain-observability";

type LifecycleRow = {
  event_key: string;
  trace_id: string;
  source_type: string;
  source_id: string;
  code: string;
  stage: string;
  outcome: string;
  actor_id: string | null;
  metadata_json: string;
};

test("lifecycle recorder persists redacted append-only evidence and deduplicates event keys", async () => {
  const db = await lifecycleDb();
  try {
    const recorder = createPlatformLifecycleRecorder(db, {
      traceId: "trace-direct",
      tenantId: "neo",
      domain: "reference",
      sourceType: "operation",
      sourceId: "operation-1",
      actorId: "+234 800 000 0001",
      provider: "reference-provider",
    });
    const input = {
      eventKey: "operation-1:completed",
      stage: "action" as const,
      outcome: "completed" as const,
      occurredAt: "2026-07-28T10:00:00.000Z",
      code: "operation.completed",
      metadata: {
        status: "completed",
        phoneNumber: "+2348000000001",
        accessToken: "provider-secret-token",
        note: "Contact buyer@example.com",
        detail: "Call +234 800 000 0001 for help",
      },
    };

    await recorder.record(input);
    await recorder.record(input);

    const rows = await lifecycleRows(db, "operation", "operation-1");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.event_key, input.eventKey);
    assert.match(rows[0]?.actor_id ?? "", /^\[redacted-phone:/);
    assert.deepEqual(JSON.parse(rows[0]?.metadata_json ?? "{}"), {
      accessToken: "[redacted-accesstoken]",
      detail: "[redacted-phone]",
      note: "[redacted-email]",
      phoneNumber: "[redacted-phonenumber]",
      status: "completed",
    });
    assert.doesNotMatch(rows[0]?.metadata_json ?? "", /2348000000001|provider-secret-token|buyer@example\.com/);

    await assert.rejects(
      db.execute("UPDATE platform_lifecycle_events SET outcome = 'failed' WHERE event_key = $1", [input.eventKey]),
      /immutable/i,
    );
    await assert.rejects(
      db.execute("DELETE FROM platform_lifecycle_events WHERE event_key = $1", [input.eventKey]),
      /immutable/i,
    );
  } finally {
    await db.close();
  }
});

test("inbox lifecycle preserves one trace through retry and completion without recording message content", async () => {
  const db = await lifecycleDb();
  try {
    const received = await receiveInboxEvent(db, {
      provider: "meta",
      eventType: "whatsapp_message",
      providerEventId: "lifecycle-inbox-1",
      conversationKey: "+2348000000002",
      payload: { body: "private buyer request" },
      now: "2026-07-28T11:00:00.000Z",
      maxAttempts: 2,
    });

    await runDurableWorkerOnce(db, {
      inbox: () => { throw new TransientProviderError("temporary provider timeout"); },
      outbox: () => undefined,
    }, { workerId: "lifecycle-worker-1", now: "2026-07-28T11:00:00.000Z" });
    await db.execute(
      "UPDATE inbox_events SET next_attempt_at = $1 WHERE id = $2",
      ["2026-07-28T11:00:01.000Z", received.event.id],
    );
    await runDurableWorkerOnce(db, {
      inbox: () => ({ outcome: "processed" }),
      outbox: () => undefined,
    }, { workerId: "lifecycle-worker-2", now: "2026-07-28T11:00:01.000Z" });

    const rows = await lifecycleRows(db, "inbox_event", received.event.id);
    assert.deepEqual(rows.map((row) => row.code).sort(), [
      "queue.received",
      "queue.claimed",
      "queue.attempted",
      "queue.retry_scheduled",
      "queue.claimed",
      "queue.attempted",
      "queue.completed",
    ].sort());
    assert.equal(new Set(rows.map((row) => row.trace_id)).size, 1);
    assert.equal(rows[0]?.trace_id, received.event.traceId);
    assert.equal(rows.find((row) => row.code === "queue.completed")?.outcome, "completed");
    assert.equal(rows.find((row) => row.code === "queue.completed")?.stage, "queue");
    assert.doesNotMatch(rows.map((row) => row.metadata_json).join(" "), /private buyer request|2348000000002/);
  } finally {
    await db.close();
  }
});

test("outbox lifecycle survives crash and replay and records reconciliation terminal outcomes", async () => {
  const db = await lifecycleDb();
  try {
    const crashCommand = (await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: "lifecycle-chat",
      payload: { body: "private delivery update" },
      idempotencyKey: "lifecycle:crash:send",
      orderingSequence: 0,
      provider: "meta",
      traceId: "trace_57700000-0000-4000-8000-000000000001",
      now: "2026-07-28T12:00:00.000Z",
    })).command;
    let providerCalls = 0;
    const acceptedKeys = new Set<string>();

    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: (command) => {
        providerCalls += 1;
        acceptedKeys.add(command.idempotencyKey);
        return { providerReference: "meta-lifecycle-1" };
      },
    }, {
      workerId: "crash-worker",
      now: "2026-07-28T12:00:00.000Z",
      afterHandler(kind) {
        if (kind === "outbox") throw new Error("crash after provider acceptance");
      },
    });
    assert.equal((await getOutboxCommand(db, crashCommand.id)).status, "dead_letter");

    await replayOutboxCommand(
      db,
      crashCommand.id,
      { actorType: "admin", actorId: "ops-lifecycle" },
      "2026-07-28T12:00:01.000Z",
    );
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: (command) => {
        providerCalls += 1;
        acceptedKeys.add(command.idempotencyKey);
        return { providerReference: "meta-lifecycle-1" };
      },
    }, { workerId: "replay-worker", now: "2026-07-28T12:00:01.000Z" });

    assert.equal(providerCalls, 2);
    assert.equal(acceptedKeys.size, 1);
    assert.equal((await getOutboxCommand(db, crashCommand.id)).status, "completed");
    const crashRows = await lifecycleRows(db, "outbox_command", crashCommand.id);
    assert.deepEqual(crashRows.map((row) => row.code).sort(), [
      "queue.queued",
      "queue.claimed",
      "queue.attempted",
      "queue.dead_letter",
      "queue.replayed",
      "queue.claimed",
      "queue.attempted",
      "queue.completed",
    ].sort());
    assert.equal(new Set(crashRows.map((row) => row.event_key)).size, crashRows.length);
    assert.deepEqual(new Set(crashRows.map((row) => row.trace_id)), new Set(["trace_57700000-0000-4000-8000-000000000001"]));
    assert.doesNotMatch(crashRows.map((row) => row.metadata_json).join(" "), /private delivery update/);

    const ambiguousCommand = (await enqueueOutboxCommand(db, {
      commandType: "payment_initialize",
      aggregateType: "order",
      aggregateId: "lifecycle-order",
      payload: { paymentId: "payment-lifecycle" },
      idempotencyKey: "lifecycle:ambiguous:payment",
      orderingSequence: 0,
      provider: "paystack",
      traceId: "trace_57700000-0000-4000-8000-000000000002",
      now: "2026-07-28T12:01:00.000Z",
    })).command;
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => {
        throw new AmbiguousProviderError("provider accepted before timeout", "paystack-lifecycle-1", { authorization: "secret" });
      },
    }, { workerId: "reconciliation-worker", now: "2026-07-28T12:01:00.000Z" });
    await resolveOutboxReconciliation(db, ambiguousCommand.id, {
      outcome: "failed",
      note: "Provider confirmed no transaction exists",
      actor: { actorType: "admin", actorId: "ops-lifecycle" },
      now: "2026-07-28T12:01:01.000Z",
    });

    const reconciliationRows = await lifecycleRows(db, "outbox_command", ambiguousCommand.id);
    assert.deepEqual(reconciliationRows.map((row) => row.code).sort(), [
      "queue.queued",
      "queue.claimed",
      "queue.attempted",
      "queue.reconciling",
      "queue.dead_letter",
    ].sort());
    assert.equal(reconciliationRows.find((row) => row.code === "queue.reconciling")?.outcome, "blocked");
    assert.equal(reconciliationRows.find((row) => row.code === "queue.dead_letter")?.outcome, "failed");
    assert.deepEqual(new Set(reconciliationRows.map((row) => row.trace_id)), new Set(["trace_57700000-0000-4000-8000-000000000002"]));
  } finally {
    await db.close();
  }
});

async function lifecycleDb(): Promise<AppDatabase> {
  const db = openTestDatabase();
  await runMigrations(db);
  return db;
}

async function lifecycleRows(db: AppDatabase, sourceType: string, sourceId: string): Promise<LifecycleRow[]> {
  return await db.query<LifecycleRow>(
    `SELECT event_key, trace_id, source_type, source_id, code, stage, outcome, actor_id, metadata_json
     FROM platform_lifecycle_events
     WHERE source_type = $1 AND source_id = $2
     ORDER BY occurred_at, id`,
    [sourceType, sourceId],
  );
}
