import assert from "node:assert/strict";
import test from "node:test";

import {
  AmbiguousProviderError,
  REPLY_PRIORITY,
  TransientProviderError,
  claimNextInboxEvent,
  claimNextOutboxCommand,
  completeOutboxCommand,
  enqueueOutboxCommand,
  enqueueOutboxCommands,
  failOutboxCommand,
  getInboxEvent,
  getOutboxCommand,
  queueSnapshot,
  receiveInboxEvent,
  replayInboxEvent,
  replayOutboxCommand,
  resolveOutboxReconciliation,
  runDurableWorkerOnce,
} from "../src/shared/durable-queue";
import { openDatabase, openTestDatabase, runMigrations } from "../src/shared/db";

test("durable inbox deduplicates receipt, leases once, and recovers an expired claim", async () => {
  const db = await queueDb();
  try {
    const first = await receiveInboxEvent(db, {
      provider: "meta",
      eventType: "whatsapp_message",
      providerEventId: "wamid-1",
      conversationKey: "+2348000000001",
      occurredAt: "2026-07-14T10:00:00.000Z",
      payload: { body: "hello" },
      now: "2026-07-14T10:00:01.000Z",
    });
    const duplicate = await receiveInboxEvent(db, {
      provider: "meta",
      eventType: "whatsapp_message",
      providerEventId: "wamid-1",
      conversationKey: "+2348000000001",
      payload: { body: "different retry envelope" },
      now: "2026-07-14T10:00:02.000Z",
    });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.event.id, first.event.id);
    assert.equal(duplicate.event.payloadHash, first.event.payloadHash);

    const claimed = await claimNextInboxEvent(db, "worker-a", { now: "2026-07-14T10:00:01.000Z", leaseMs: 1_000 });
    assert.equal(claimed?.id, first.event.id);
    assert.equal(await claimNextInboxEvent(db, "worker-b", { now: "2026-07-14T10:00:01.500Z" }), undefined);
    const recovered = await claimNextInboxEvent(db, "worker-b", { now: "2026-07-14T10:00:02.001Z" });
    assert.equal(recovered?.id, first.event.id);
    assert.equal(recovered?.attempts, 2);
  } finally {
    await db.close();
  }
});

test("inbox correlation remains stable through duplicate receipt and retry lifecycle events", async () => {
  const db = await queueDb();
  try {
    const first = await receiveInboxEvent(db, {
      provider: "meta",
      eventType: "whatsapp_message",
      providerEventId: "wamid-correlation-retry",
      conversationKey: "+2348000000099",
      payload: { body: "retry safely" },
      traceId: "queue_request_20260809",
      now: "2026-08-09T10:00:00.000Z",
    });
    const duplicate = await receiveInboxEvent(db, {
      provider: "meta",
      eventType: "whatsapp_message",
      providerEventId: "wamid-correlation-retry",
      conversationKey: "+2348000000099",
      payload: { body: "ignored duplicate body" },
      traceId: "replacement_request_20260809",
      now: "2026-08-09T10:00:01.000Z",
    });
    const retried = await runDurableWorkerOnce(db, {
      inbox: () => { throw new TransientProviderError("captured timeout"); },
      outbox: () => undefined,
    }, { now: "2026-08-09T10:00:02.000Z" });
    assert.match(first.event.traceId, /^trace_/);
    assert.equal(duplicate.event.traceId, first.event.traceId);
    assert.equal(retried.inbox?.status, "retry");
    assert.equal(retried.inbox?.traceId, first.event.traceId);
    assert.equal(retried.inbox?.attempts, 1);
  } finally {
    await db.close();
  }
});

test("worker restart reuses the stable outbox key so the provider can deduplicate the command", async () => {
  const db = await queueDb();
  try {
    const queued = await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: "chat-1",
      payload: { body: "Order paid" },
      idempotencyKey: "inbound-1:whatsapp_response:0",
      orderingSequence: 0,
      provider: "meta",
      traceId: "trace-1",
      now: "2026-07-14T10:00:00.000Z",
    });
    assert.equal((await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: "chat-1",
      payload: { body: "Order paid" },
      idempotencyKey: "inbound-1:whatsapp_response:0",
      orderingSequence: 0,
      provider: "meta",
      now: "2026-07-14T10:00:00.000Z",
    })).duplicate, true);
    const second = (await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send",
      aggregateType: "conversation",
      aggregateId: "chat-1",
      payload: { body: "Dispatch update" },
      idempotencyKey: "inbound-2:whatsapp_response:0",
      orderingSequence: 0,
      provider: "meta",
      now: "2026-07-14T10:00:00.000Z",
    })).command;
    assert.equal(queued.command.orderingSequence, 0);
    assert.equal(second.orderingSequence, 1);

    let providerCalls = 0;
    let externalEffects = 0;
    const acceptedKeys = new Set<string>();
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: (command) => {
        providerCalls += 1;
        if (!acceptedKeys.has(command.idempotencyKey)) { acceptedKeys.add(command.idempotencyKey); externalEffects += 1; }
        return { providerReference: "meta-1" };
      },
    }, {
      workerId: "worker-a",
      now: "2026-07-14T10:00:00.000Z",
      afterHandler(kind) { if (kind === "outbox") throw new Error("crash after local/provider boundary"); },
    });
    assert.equal(providerCalls, 1);
    assert.equal((await getOutboxCommand(db, queued.command.id)).status, "dead_letter");
    await replayOutboxCommand(db, queued.command.id, { actorType: "admin", actorId: "ops-1" }, "2026-07-14T10:00:01.000Z");
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox(command) {
        assert.equal(command.idempotencyKey, "inbound-1:whatsapp_response:0");
        providerCalls += 1;
        if (!acceptedKeys.has(command.idempotencyKey)) { acceptedKeys.add(command.idempotencyKey); externalEffects += 1; }
        return { providerReference: "meta-1" };
      },
    }, { workerId: "worker-b", now: "2026-07-14T10:00:01.000Z" });
    assert.equal(providerCalls, 2);
    assert.equal(externalEffects, 1);
    assert.equal((await getOutboxCommand(db, queued.command.id)).status, "completed");
  } finally {
    await db.close();
  }
});

test("concurrent enqueues of one idempotency key all return the same command without a unique-constraint error", async () => {
  const db = await queueDb();
  try {
    const enqueue = (body: string) => enqueueOutboxCommand(db, {
      commandType: "logistics_quote",
      aggregateType: "order",
      aggregateId: "order-race-1",
      payload: { body },
      idempotencyKey: "logistics_quote:seller-order:order-race-1:quote:attempt:2",
      orderingSequence: 0,
      provider: "mock",
      now: "2026-07-14T10:00:00.000Z",
    });
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, index) => enqueue(`attempt ${index}`)));
    assert.deepEqual(results.map((result) => result.status === "fulfilled" ? "ok" : String(result.reason)), Array(6).fill("ok"));
    const settled = results.map((result) => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof enqueue>>>).value);
    assert.equal(new Set(settled.map((result) => result.command.id)).size, 1, "every caller gets the one stored command");
    assert.deepEqual(settled.map((result) => result.duplicate).sort(), [false, true, true, true, true, true]);
    const stored = settled.find((result) => !result.duplicate)!.command;
    assert.ok(settled.every((result) => JSON.stringify(result.command.payload) === JSON.stringify(stored.payload)), "losing callers receive the stored payload, not their own");
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*)::int AS count FROM outbox_commands WHERE idempotency_key = $1", [stored.idempotencyKey]))?.count, 1);
  } finally {
    await db.close();
  }
});

test("many commands queued together get the ordering numbers, limits and duplicate answers of single sends", async () => {
  const db = await queueDb();
  try {
    const input = (aggregateId: string, key = aggregateId, extra: Partial<Parameters<typeof enqueueOutboxCommand>[1]> = {}) => ({
      commandType: "logistics_quote" as const, aggregateType: "order", aggregateId, payload: { body: key }, idempotencyKey: `batch:${key}`, orderingSequence: 0, provider: "mock", now: "2026-07-14T10:00:00.000Z", ...extra,
    });
    await enqueueOutboxCommand(db, input("order-b", "earlier"));
    const queued = await enqueueOutboxCommands(db, [
      input("order-c", "c", { orderingSequence: 7, priority: 5, notBefore: "2026-07-14T11:00:00.000Z", maxAttempts: 3 }), input("order-a"), input("order-b"),
    ]);
    assert.deepEqual(queued.map(({ command, duplicate }) => [command.aggregateId, command.orderingSequence, command.priority, command.nextAttemptAt, command.maxAttempts, duplicate]), [
      ["order-c", 7, 5, "2026-07-14T11:00:00.000Z", 3, false],
      ["order-a", 0, 100, "2026-07-14T10:00:00.000Z", 8, false],
      ["order-b", 1, 100, "2026-07-14T10:00:00.000Z", 8, false],
    ]);
    const again = await enqueueOutboxCommands(db, [input("order-a"), input("order-d"), input("order-b", "earlier", { payload: { body: "not stored" } })]);
    assert.deepEqual(again.map(({ command, duplicate }) => [command.aggregateId, command.orderingSequence, (command.payload as { body: string }).body, duplicate]), [["order-a", 0, "order-a", true], ["order-d", 0, "order-d", false], ["order-b", 0, "earlier", true]]);
    assert.equal((await enqueueOutboxCommand(db, input("order-c", "after"))).command.orderingSequence, 8);
    for (const [key, requested, expected] of [["higher", 20, 20], ["lower", 3, 21]] as const) assert.equal((await enqueueOutboxCommands(db, [input("order-a", key, { orderingSequence: requested })]))[0]?.command.orderingSequence, expected, key);
    for (const [key, requested, expected] of [["higher alone", 30, 30], ["lower alone", 3, 31]] as const) assert.equal((await enqueueOutboxCommand(db, input("order-a", key, { orderingSequence: requested }))).command.orderingSequence, expected, key);
    const padded = [...await enqueueOutboxCommands(db, [input("order-f", " padded\n")]), ...await enqueueOutboxCommands(db, [input("order-f", " padded\n")])];
    assert.deepEqual(padded.map(({ command, duplicate }) => [command.idempotencyKey, command.orderingSequence, duplicate]), [["batch: padded", 0, false], ["batch: padded", 0, true]]);
    assert.deepEqual(await enqueueOutboxCommands(db, []), []);
    assert.equal((await db.queryOne<{ count: number }>("SELECT count(*)::int AS count FROM outbox_commands"))?.count, 11);
  } finally {
    await db.close();
  }
});

test("commands for the same aggregates get the same numbers together as one after another", async () => {
  const db = await queueDb();
  try {
    let state = 850;
    const random = (limit: number) => { state = Math.imul(state ^ state >>> 15, 1 | state) + 0x6D2B79F5 | 0; return ((state ^ state >>> 14) >>> 0) % limit; };
    for (let round = 0; round < 25; round += 1) {
      // Few aggregates and keys, so both repeat within a batch and between batches.
      const batches = Array.from({ length: 3 }, () => Array.from({ length: 1 + random(9) }, () => ({ aggregate: random(3), key: random(24), requested: random(4) ? 0 : random(9) })));
      const outcome = async (side: string, together: boolean) => {
        const seen: unknown[] = [];
        for (const batch of batches) {
          const inputs = batch.map(({ aggregate, key, requested }) => ({ commandType: "logistics_quote" as const, aggregateType: "order", aggregateId: `${side}-${round}-${aggregate}`, payload: { requested },
            idempotencyKey: `${side}-${round}-${key}`, orderingSequence: requested, provider: "mock", now: "2026-07-14T10:00:00.000Z" }));
          const queued = together ? await enqueueOutboxCommands(db, inputs) : [];
          if (!together) for (const input of inputs) queued.push(await enqueueOutboxCommand(db, input));
          seen.push(queued.map(({ command, duplicate }) => [command.aggregateId.slice(side.length), command.orderingSequence, command.payload, duplicate]));
        }
        return [seen, await db.query("SELECT right(aggregate_id, 1) AS aggregate, next_value FROM outbox_aggregate_sequences WHERE aggregate_id LIKE $1 ORDER BY 1", [`${side}-${round}-%`])];
      };
      assert.deepEqual(await outcome("together", true), await outcome("single", false), `round ${round}`);
    }
  } finally {
    await db.close();
  }
});

test("two groups of commands that share aggregates in opposite order wait for each other instead of deadlocking", async () => {
  const db = await queueDb();
  try {
    const input = (aggregateId: string, key: string) => ({ commandType: "logistics_quote" as const, aggregateType: "order", aggregateId, payload: {}, idempotencyKey: key, orderingSequence: 0, provider: "mock", now: "2026-07-14T10:00:00.000Z" });
    let locked!: (pid: number) => void, release!: () => void;
    const holding = new Promise<number>((resolve) => { locked = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const first = db.transaction(async (transaction) => {
      await enqueueOutboxCommand(transaction, input("order-a", "first-a"));
      locked((await transaction.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
      await released;
      return (await enqueueOutboxCommand(transaction, input("order-z", "first-z"))).command.orderingSequence;
    });
    const pid = await holding;
    const second = enqueueOutboxCommands(db, [input("order-z", "second-z"), input("order-a", "second-a")]);
    second.catch(() => undefined);
    try {
      for (let tries = 0; !(await db.queryOne("SELECT 1 AS blocked FROM pg_locks WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))", [pid])); tries++) {
        assert.ok(tries < 500, "the second group never waited");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally { release(); }
    assert.equal(await first, 0);
    assert.deepEqual((await second).map(({ command }) => [command.aggregateId, command.orderingSequence]), [["order-z", 1], ["order-a", 1]]);
  } finally {
    await db.close();
  }
});

test("transient failures back off while ambiguous provider outcomes require reconciliation", async () => {
  const db = await queueDb();
  try {
    const inbox = (await receiveInboxEvent(db, {
      provider: "meta", eventType: "whatsapp_message", providerEventId: "retry-1", conversationKey: "phone-1",
      payload: { body: "hello" }, now: "2026-07-14T10:00:00.000Z", maxAttempts: 2,
    })).event;
    await runDurableWorkerOnce(db, {
      inbox: () => { throw new TransientProviderError("temporary planner timeout"); },
      outbox: () => undefined,
    }, { now: "2026-07-14T10:00:00.000Z" });
    assert.equal((await getInboxEvent(db, inbox.id)).status, "retry");
    await db.execute("UPDATE inbox_events SET next_attempt_at = $1 WHERE id = $2", ["2026-07-14T10:00:01.000Z", inbox.id]);
    await runDurableWorkerOnce(db, {
      inbox: () => { throw new TransientProviderError("temporary planner timeout"); },
      outbox: () => undefined,
    }, { now: "2026-07-14T10:00:01.000Z" });
    assert.equal((await getInboxEvent(db, inbox.id)).status, "dead_letter");
    await replayInboxEvent(db, inbox.id, { actorType: "admin", actorId: "ops-1" }, "2026-07-14T10:00:02.000Z");
    assert.equal((await getInboxEvent(db, inbox.id)).status, "pending");

    const command = (await enqueueOutboxCommand(db, {
      commandType: "payment_initialize", aggregateType: "order", aggregateId: "order-1", payload: { paymentId: "payment-1" },
      idempotencyKey: "order-1:payment-1", orderingSequence: 0, provider: "paystack", now: "2026-07-14T10:00:02.000Z",
    })).command;
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => { throw new AmbiguousProviderError("provider timed out after accepting request", "ps-ref-1", { accepted: true }); },
    }, { now: "2026-07-14T10:00:02.000Z" });
    const reconciling = await getOutboxCommand(db, command.id);
    assert.equal(reconciling.status, "reconciling");
    assert.equal(reconciling.reconciliationStatus, "pending");
    assert.equal(reconciling.providerReference, "ps-ref-1");
    assert.equal(await claimNextOutboxCommand(db, "worker-c", { now: "2026-07-14T10:00:03.000Z" }), undefined);
    assert.deepEqual((await queueSnapshot(db)).outbox, { reconciling: 1 });
    const failed = await resolveOutboxReconciliation(db, command.id, {
      outcome: "failed",
      note: "Provider confirmed no transaction exists",
      actor: { actorType: "admin", actorId: "ops-1" },
      now: "2026-07-14T10:00:04.000Z",
    });
    assert.equal(failed.status, "dead_letter");
    assert.equal(failed.reconciliationStatus, "failed");
    assert.equal((await replayOutboxCommand(db, command.id, { actorType: "admin", actorId: "ops-1" })).status, "pending");
  } finally {
    await db.close();
  }
});

test("provider status codes trigger retries but digits inside a case ID do not", async () => {
  const db = await queueDb();
  try {
    const now = "2026-07-14T10:00:00.000Z";
    const queued = await enqueueOutboxCommand(db, {
      commandType: "payout_transfer", aggregateType: "payout", aggregateId: "payout-1", payload: {},
      idempotencyKey: "payout-1:transfer", orderingSequence: 0, provider: "mock", now,
    });
    const retry = await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => { throw new Error("Provider returned HTTP 503"); },
    }, { now });
    assert.equal(retry.outbox?.id, queued.command.id);
    assert.equal(retry.outbox?.status, "retry");

    const message = "Payout execution is blocked by unresolved financial reconciliation divergence 429a503b-6a92-4cc5-925c-ed4b2473fef3.";
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => { throw new Error(message); },
    }, { now: retry.outbox.nextAttemptAt });
    const blocked = await getOutboxCommand(db, queued.command.id);
    assert.equal(blocked.status, "dead_letter");
    assert.equal(blocked.errorMessage, message);
  } finally {
    await db.close();
  }
});

test("an aborted provider request is retried instead of dead-lettered on its first attempt", async () => {
  const db = await queueDb();
  try {
    const aborted = (await receiveInboxEvent(db, {
      provider: "meta", eventType: "whatsapp_message", providerEventId: "retry-abort", conversationKey: "phone-abort",
      payload: { body: "Fashion products" }, now: "2026-07-14T10:00:02.000Z", maxAttempts: 2,
    })).event;
    await runDurableWorkerOnce(db, {
      inbox: () => {
        const error = new Error("This operation was aborted");
        error.name = "AbortError";
        throw error;
      },
      outbox: () => undefined,
    }, { now: "2026-07-14T10:00:02.000Z" });
    assert.equal((await getInboxEvent(db, aborted.id)).status, "retry");
  } finally {
    await db.close();
  }
});

for (const [commandType, aggregateType] of [
  ["whatsapp_send", "conversation"], ["whatsapp_send", "retention_notification"], ["payout_transfer", "payout"], ["neo_notification", "neo_notification"],
] as const) {
  test(`a failed ${commandType} for a ${aggregateType} is ${commandType === "neo_notification" ? "recorded together with" : "saved before"} its follow-up step`, async () => {
    const db = await queueDb();
    try {
      for (const [error, status] of [[new TransientProviderError("Fixture timeout"), "retry"], [new Error("Fixture refusal"), "dead_letter"]] as const) {
        const { command } = await enqueueOutboxCommand(db, { provider: "meta", commandType, aggregateType, aggregateId: status, orderingSequence: 1,
          idempotencyKey: `${commandType}-${status}`, payload: {} });
        const seen: unknown[] = [];
        const run = (followUp: () => Promise<unknown>) => runDurableWorkerOnce(db, {
          inbox: () => ({}), notificationsEnabled: true, outbox: () => { throw error; },
          afterOutboxFailure: async (failed, cause) => { seen.push([failed.id, failed.status, cause]); await followUp(); },
        });
        // `requireTopLevel` refuses to run inside another transaction.
        const ownTransaction = () => db.transaction(async () => { throw new Error("Fixture follow-up failure"); }, { requireTopLevel: true });
        const together = commandType === "neo_notification";
        await assert.rejects(run(ownTransaction), together ? /requires a committed transaction/ : /Fixture follow-up failure/);
        assert.deepEqual(seen, [[command.id, status, error]]);
        assert.equal((await getOutboxCommand(db, command.id)).status, together ? "processing" : status);
      }
    } finally {
      await db.close();
    }
  });
}

test("a dead-lettered WhatsApp send does not freeze later replies while consequential commands stay ordered", async () => {
  const db = await queueDb();
  try {
    const firstReply = (await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: "chat-dead-letter",
      payload: { body: "First reply" }, idempotencyKey: "chat-dead-letter:first", orderingSequence: 0, provider: "meta",
    })).command;
    const nextReply = (await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: "chat-dead-letter",
      payload: { body: "Next reply" }, idempotencyKey: "chat-dead-letter:next", orderingSequence: 0, provider: "meta",
    })).command;
    const claimedFirstReply = await claimNextOutboxCommand(db, "whatsapp-worker");
    assert.equal(claimedFirstReply?.id, firstReply.id);
    await failOutboxCommand(db, claimedFirstReply!, new Error("Meta rejected the earlier reply"));
    assert.equal((await getOutboxCommand(db, firstReply.id)).status, "dead_letter");
    const claimedNextReply = await claimNextOutboxCommand(db, "whatsapp-worker");
    assert.equal(claimedNextReply?.id, nextReply.id);
    await completeOutboxCommand(db, nextReply.id);

    const firstPayment = (await enqueueOutboxCommand(db, {
      commandType: "payment_initialize", aggregateType: "order", aggregateId: "order-dead-letter",
      payload: { orderId: "order-dead-letter" }, idempotencyKey: "order-dead-letter:first", orderingSequence: 0, provider: "paystack",
    })).command;
    await enqueueOutboxCommand(db, {
      commandType: "payment_initialize", aggregateType: "order", aggregateId: "order-dead-letter",
      payload: { orderId: "order-dead-letter" }, idempotencyKey: "order-dead-letter:next", orderingSequence: 0, provider: "paystack",
    });
    const claimedFirstPayment = await claimNextOutboxCommand(db, "payment-worker");
    assert.equal(claimedFirstPayment?.id, firstPayment.id);
    await failOutboxCommand(db, claimedFirstPayment!, new Error("Payment initialization was rejected"));
    assert.equal(await claimNextOutboxCommand(db, "payment-worker"), undefined);
  } finally {
    await db.close();
  }
});

test("replies go ahead of waiting alerts, behind paid and action-required sends, and never hold alerts back for good", async () => {
  const db = await queueDb();
  try {
    const add = async (name: string, minute: number, priority?: number) => enqueueOutboxCommand(db, {
      commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: name, payload: { body: name },
      idempotencyKey: name, orderingSequence: 0, priority, provider: "meta", now: `2026-07-14T10:${String(minute).padStart(2, "0")}:00.000Z`,
    });
    for (let index = 0; index < 10; index++) await add(`alert-${index}`, index);
    for (let index = 0; index < 10; index++) await add(`reply-${index}`, 20 + index, REPLY_PRIORITY);
    await add("action-required", 40, 20);
    await add("paid-pass", 41, 10);

    const claimed: string[] = [];
    for (let index = 0; index < 12; index++) {
      const command = await claimNextOutboxCommand(db, "whatsapp-worker", { now: "2026-07-14T11:00:00.000Z" });
      claimed.push(command!.aggregateId);
      await completeOutboxCommand(db, command!.id);
    }
    assert.deepEqual(claimed.slice(0, 2), ["paid-pass", "action-required"]);
    // Ten claims in a row hold two alert turns wherever the count started.
    assert.deepEqual(claimed.slice(2).filter((name) => name.startsWith("alert")), ["alert-0", "alert-1"]);
    assert.deepEqual(claimed.slice(2).filter((name) => name.startsWith("reply")), Array.from({ length: 8 }, (_, index) => `reply-${index}`));
  } finally {
    await db.close();
  }
});

async function queueDb() {
  const db = openTestDatabase();
  await runMigrations(db);
  return db;
}

test("a command queued in a group is stored exactly like the same command queued alone", async () => {
  const db = await queueDb();
  try {
    const input = {
      tenantId: "neo-homes", domain: "homes", commandContractVersion: "v9", commandType: "domain_notification" as const, aggregateType: "homes_subscription", actionId: "action", payload: { z: 1, a: ["it's \"quoted\"", "back\\slash {a,b}", "NULL", null] },
      orderingSequence: 4, priority: 10, provider: "meta", maxAttempts: 3, notBefore: "2026-07-14T11:00:00.000Z", now: "2026-07-14T10:00:00.000Z",
    };
    const plain = { commandType: "payment_refund" as const, aggregateType: "payment", payload: {}, orderingSequence: 0, provider: "mock", now: "2026-07-14T10:00:00.000Z" };
    const stored = async () => (await db.query<Record<string, unknown>>("SELECT * FROM outbox_commands ORDER BY aggregate_id")).map(({ id, trace_id, ...row }) => { assert.ok(id && trace_id); return row; });
    const both = [{ ...input, aggregateId: "a", idempotencyKey: "a" }, { ...plain, aggregateId: "b", idempotencyKey: "b" }];
    for (const one of both) await enqueueOutboxCommand(db, one);
    const alone = await stored();
    await db.execute("DELETE FROM outbox_commands");
    await db.execute("DELETE FROM outbox_aggregate_sequences");
    await enqueueOutboxCommands(db, both);
    assert.equal(alone.length, 2);
    assert.deepEqual(await stored(), alone);
  } finally {
    await db.close();
  }
});
