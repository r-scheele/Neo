import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { randomUUID } from "node:crypto";

import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import {
  claimNextOutboxCommand,
  enqueueOutboxCommand,
  getInboxEvent,
  getOutboxCommand,
  receiveInboxEvent,
  runDurableWorkerOnce,
} from "../src/shared/durable-queue";
import { isConnectionLossError, TransactionOutcomeUnknownError } from "../src/shared/postgres-errors";

const databaseUrl = testPostgresDatabaseUrl();

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** Races a promise against a timeout so a hang can never stall the test runner. */
async function settle<T>(promise: Promise<T>, ms: number): Promise<{ status: "resolved"; value: T } | { status: "rejected"; error: unknown } | { status: "timeout" }> {
  return Promise.race([
    promise.then((value) => ({ status: "resolved" as const, value }), (error) => ({ status: "rejected" as const, error })),
    delay(ms).then(() => ({ status: "timeout" as const })),
  ]);
}

/** Sets short-lived Postgres timeouts so hang scenarios fail fast, restoring the prior values after. */
function withPostgresTimeouts<T>(timeouts: Record<string, string>, action: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(timeouts)) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  return action().finally(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function connectionLossError(message = "terminating connection due to administrator command", code = "57P01"): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

async function queueDb() {
  const db = openTestDatabase();
  await runMigrations(db);
  return db;
}

/** A TCP proxy in front of Postgres whose forwarding can be frozen to simulate a silent connection. */
function silentProxy(targetUrl: string) {
  const target = new URL(targetUrl);
  let frozen = false;
  const proxy = net.createServer((client) => {
    const server = net.connect(Number(target.port), target.hostname);
    client.on("data", (chunk) => { if (!frozen) server.write(chunk); });
    server.on("data", (chunk) => { if (!frozen) client.write(chunk); });
    client.on("error", () => {});
    server.on("error", () => {});
    client.on("close", () => server.destroy());
    server.on("close", () => { if (!frozen) client.destroy(); });
  });
  return {
    listen: () => new Promise<number>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve((proxy.address() as net.AddressInfo).port))),
    freeze: () => { frozen = true; },
    thaw: () => { frozen = false; },
    close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
  };
}

test("a definite connection loss during a send retries instead of dead-lettering or reconciling", async () => {
  const db = await queueDb();
  try {
    const now = "2026-07-14T10:00:00.000Z";
    const queued = await enqueueOutboxCommand(db, {
      domain: "commerce", commandType: "whatsapp_send", aggregateType: "order", aggregateId: "order-loss",
      idempotencyKey: "order-loss:send", orderingSequence: 0, provider: "meta", payload: { text: "hi" }, now,
    });
    let sends = 0;
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => { sends += 1; throw connectionLossError(); },
    }, { now });
    const failed = await getOutboxCommand(db, queued.command.id);
    assert.equal(failed.status, "retry", "a definite connection loss must retry, not dead-letter");
    assert.equal(failed.reconciliationStatus, "none");
    assert.equal(sends, 1, "the handler was invoked exactly once and did not complete a send");

    // "not queryable" is also a definite connection loss, not an unknown commit outcome.
    const queued2 = await enqueueOutboxCommand(db, {
      domain: "commerce", commandType: "whatsapp_send", aggregateType: "order", aggregateId: "order-loss2",
      idempotencyKey: "order-loss2:send", orderingSequence: 0, provider: "meta", payload: { text: "hi" }, now,
    });
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => { throw connectionLossError("Client has encountered a connection error and is not queryable"); },
    }, { now });
    assert.equal((await getOutboxCommand(db, queued2.command.id)).status, "retry");
  } finally {
    await db.close();
  }
});

test("an unknown commit outcome before any send retries instead of reconciling", async () => {
  const db = await queueDb();
  try {
    const now = "2026-07-14T10:00:00.000Z";
    const queued = await enqueueOutboxCommand(db, {
      domain: "commerce", commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: "chat-unknown",
      idempotencyKey: "chat-unknown:first", orderingSequence: 0, provider: "meta", payload: { text: "hello" }, now,
    });
    let sends = 0;
    const result = await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      // The handler's own pre-send transaction lost its connection mid-commit: nothing was sent.
      outbox: () => { sends += 1; throw new TransactionOutcomeUnknownError(); },
    }, { now });
    assert.equal(sends, 1, "the handler was invoked once and threw before reaching the send");
    assert.equal(result.outbox?.status, "retry", "a pre-send unknown commit must retry, not reconcile");
    assert.equal(result.outbox?.reconciliationStatus, "none");
    const stored = await getOutboxCommand(db, queued.command.id);
    assert.equal(stored.status, "retry");
  } finally {
    await db.close();
  }
});

test("inbox events with a definite connection loss retry instead of dead-lettering on the first attempt", async () => {
  const db = await queueDb();
  try {
    const now = "2026-07-14T10:00:00.000Z";
    const event = (await receiveInboxEvent(db, {
      provider: "meta", eventType: "whatsapp_message", providerEventId: "loss-inbox", conversationKey: "chat-loss",
      payload: { body: "hello" }, now,
    })).event;
    await runDurableWorkerOnce(db, {
      inbox: () => { throw connectionLossError(); },
      outbox: () => undefined,
    }, { now });
    const failed = await getInboxEvent(db, event.id);
    assert.equal(failed.status, "retry", "a definite connection loss must retry, not dead-letter");
    assert.equal(failed.attempts, 1);
  } finally {
    await db.close();
  }
});

test("scheduled work with a connection loss retries instead of dead-lettering", async () => {
  const db = await queueDb();
  try {
    const now = new Date().toISOString();
    const queued = await enqueueOutboxCommand(db, {
      domain: "neo-core", commandType: "neo_scheduled_action", aggregateType: "s", aggregateId: "sched-loss",
      idempotencyKey: "sched-loss:1", orderingSequence: 0, provider: "internal", payload: {}, now,
    });
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => undefined,
      scheduledOutbox: { lockScope: async () => {}, recordFailure: async () => {}, execute: async () => { throw connectionLossError(); } },
    }, { now });
    const failed = await getOutboxCommand(db, queued.command.id);
    assert.equal(failed.status, "retry", "scheduled work with a connection loss must retry, not dead-letter");
  } finally {
    await db.close();
  }
});

test("a completion commit lost after a send keeps its provider reference and never sends twice", async () => {
  const db = await queueDb();
  const observer = openDatabase(databaseUrl);
  try {
    // Make the completion UPDATE commit block, then kill it mid-commit.
    await db.execute("CREATE OR REPLACE FUNCTION slow_completion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status = 'completed' THEN PERFORM pg_sleep(10); END IF; RETURN NULL; END $$");
    await db.execute("CREATE CONSTRAINT TRIGGER slow_completion_trigger AFTER UPDATE ON outbox_commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_completion()");
    const now = "2026-07-14T10:00:00.000Z";
    const queued = await enqueueOutboxCommand(db, {
      domain: "commerce", commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: "chat-ref",
      idempotencyKey: "chat-ref:send", orderingSequence: 0, provider: "meta", payload: { text: "hello" }, now,
    });
    let sends = 0;
    const killer = (async () => {
      for (let i = 0; i < 200; i += 1) {
        await delay(25);
        const row = await observer.queryOne<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query = 'COMMIT' AND wait_event = 'PgSleep' LIMIT 1");
        if (row) { await observer.queryOne("SELECT pg_terminate_backend($1)", [row.pid]); return; }
      }
    })();
    const result = await settle(runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => { sends += 1; return { providerReference: "wamid.123", response: { ok: 1 } }; },
    }, { now }), 15_000);
    await killer;
    assert.equal(result.status, "resolved", "the worker pass must settle after the commit loss");
    const stored = await getOutboxCommand(db, queued.command.id);
    assert.equal(stored.status, "reconciling", "a post-send commit loss must reconcile");
    assert.equal(stored.providerReference, "wamid.123", "the provider reference must survive the completion commit loss");
    assert.equal(sends, 1, "the handler sent exactly once");

    // A reconciling command is not claimable, so a later pass cannot send it again.
    assert.equal(await claimNextOutboxCommand(db, "worker-2", { now }), undefined);
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: () => { sends += 1; return { providerReference: "wamid.123" }; },
    }, { now });
    assert.equal(sends, 1, "a reconciling command must never be re-sent");
  } finally {
    await observer.close();
    await db.close();
  }
});

test("a silently stalled connection fails queries and close with bounded timeouts", async () => {
  await withPostgresTimeouts({
    POSTGRES_QUERY_TIMEOUT_MS: "1200",
    POSTGRES_SHUTDOWN_TIMEOUT_MS: "1500",
    POSTGRES_CONNECT_TIMEOUT_MS: "1500",
  }, async () => {
    const proxy = silentProxy(databaseUrl);
    const proxyPort = await proxy.listen();
    const proxied = databaseUrl.replace(new URL(databaseUrl).host, `127.0.0.1:${proxyPort}`);
    const db = openDatabase(proxied);
    const table = `stalled_${randomUUID().replaceAll("-", "")}`;
    try {
      await db.execute(`CREATE TABLE ${table} (id int)`);
      const transaction = db.transaction(async (tx) => {
        await tx.query("SELECT 1");
        proxy.freeze();
        await tx.query("SELECT 2");
      });
      const result = await settle(transaction, 5_000);
      assert.equal(result.status, "rejected", "a stalled query must fail, not hang");
      proxy.thaw();
      const closed = await settle(db.close(), 5_000);
      assert.equal(closed.status, "resolved", "close() must complete after a stalled connection");
    } finally {
      proxy.thaw();
      await settle(db.close(), 5_000);
      await proxy.close();
    }
  });
});

test("an exhausted pool fails new work with a bounded timeout instead of hanging", async () => {
  await withPostgresTimeouts({ POSTGRES_CONNECT_TIMEOUT_MS: "800", POSTGRES_QUERY_TIMEOUT_MS: "1500" }, async () => {
    const db = openTestDatabase();
    const observer = openDatabase(databaseUrl);
    try {
      await db.execute("CREATE TABLE exhausted (id int)");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const transactions = Array.from({ length: 10 }, () => db.transaction(async (tx) => { await tx.query("SELECT 1"); await gate; }));
      await delay(400);
      const result = await settle(db.query("SELECT 1"), 5_000);
      assert.equal(result.status, "rejected", "a query against an exhausted pool must fail with a bounded timeout, not hang");
      release();
      await Promise.all(transactions);
      const after = await settle(db.queryOne<{ ok: number }>("SELECT 1 AS ok"), 5_000);
      assert.equal(after.status, "resolved", "the pool must recover once clients are released");
      assert.equal(after.value!.ok, 1);
    } finally {
      await settle(db.close(), 5_000);
      await observer.close();
    }
  });
});

test("close with an open transaction completes and later calls reject instead of hanging", async () => {
  await withPostgresTimeouts({ POSTGRES_SHUTDOWN_TIMEOUT_MS: "1500", POSTGRES_QUERY_TIMEOUT_MS: "1200" }, async () => {
    const db = openTestDatabase();
    const observer = openDatabase(databaseUrl);
    try {
      await db.execute("CREATE TABLE closing (id int)");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const transaction = db.transaction(async (tx) => { await tx.query("SELECT 1"); await gate; });
      await delay(300);
      const closed = await settle(db.close(), 5_000);
      assert.equal(closed.status, "resolved", "close() must complete even with an open transaction");
      release();
      await settle(transaction, 5_000);
      const after = await settle(db.query("SELECT 1"), 5_000);
      assert.equal(after.status, "rejected", "calls after close() must reject, not hang");
    } finally {
      await observer.close();
    }
  });
});

test("isConnectionLossError does not treat ordinary SQL errors mentioning socket or network as connection loss", () => {
  assert.equal(isConnectionLossError(new Error('insert violates constraint "network_fk"')), false);
  assert.equal(isConnectionLossError(new Error('column "socket_id" does not exist')), false);
  assert.equal(isConnectionLossError(connectionLossError()), true);
  assert.equal(isConnectionLossError(new Error("Client has encountered a connection error and is not queryable")), true);
});
