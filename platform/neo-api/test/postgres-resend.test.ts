/**
 * Neo#795: losing the database connection must never cause a message to be sent twice.
 * Every case that involves a send counts the sends.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import {
  claimNextOutboxCommand, enqueueOutboxCommand, getInboxEvent, getOutboxCommand, markDurableOutboxDispatchStarted,
  NEO_PROVIDER_CAPABILITY, receiveInboxEvent, runDurableWorkerOnce,
} from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { TransactionOutcomeUnknownError } from "../src/shared/postgres-errors";
import { createCertifiedWhatsAppProvider } from "../src/shared/provider-certification";
import { createRuntimeWorkerHandlers, deliverWhatsAppOutboxCommand, receiveWhatsAppCallback, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";
import { mockPaymentProvider } from "../src/shared/payments";
import { mockLogisticsProvider } from "../src/shared/shipments";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";

const databaseUrl = testPostgresDatabaseUrl();
const NOW = "2026-07-14T10:00:00.000Z";
const LATER = "2099-07-14T10:00:00.000Z";

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function queueDb(): Promise<AppDatabase> {
  const db = openTestDatabase();
  await runMigrations(db);
  return db;
}

async function withEnv<T>(values: Record<string, string>, action: () => Promise<T> | T): Promise<T> {
  const previous = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  try { return await action(); }
  finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Ends the backend that runs the matching write, either inside that statement or inside its COMMIT. */
async function killOnWrite(db: AppDatabase, table: string, status: string, at: "statement" | "commit") {
  await db.execute("CREATE OR REPLACE FUNCTION kill_backend() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(5); RETURN NEW; END $$");
  await db.execute(at === "commit"
    ? `CREATE CONSTRAINT TRIGGER kill_on_write AFTER UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status = '${status}') EXECUTE FUNCTION kill_backend()`
    : `CREATE TRIGGER kill_on_write BEFORE UPDATE ON ${table} FOR EACH ROW WHEN (NEW.status = '${status}') EXECUTE FUNCTION kill_backend()`);
}

async function enqueueSend(db: AppDatabase, input: { commandType?: "whatsapp_send" | "domain_notification"; payload?: unknown; provider?: string; now?: string } = {}) {
  const key = randomUUID();
  return (await enqueueOutboxCommand(db, {
    commandType: input.commandType ?? "whatsapp_send", aggregateType: "conversation", aggregateId: key,
    idempotencyKey: key, orderingSequence: 0, provider: input.provider ?? "meta", payload: input.payload ?? { body: "hi" }, now: input.now ?? NOW,
  })).command;
}

for (const commandType of ["whatsapp_send", "domain_notification"] as const) {
  for (const at of ["statement", "commit"] as const) {
    test(`a ${commandType} whose completion ${at} is lost after the send reconciles with its reference and sends once`, { timeout: 60_000 }, async () => {
      const db = await queueDb();
      try {
        const queued = await enqueueSend(db, { commandType, payload: { kind: "rental_cost_change" } });
        await killOnWrite(db, "outbox_commands", "completed", at);
        let sends = 0;
        const handlers = { inbox: () => undefined, outbox: () => { sends += 1; return { providerReference: "wamid.once" }; } };
        await runDurableWorkerOnce(db, handlers, { now: NOW });
        await runDurableWorkerOnce(db, handlers, { now: LATER });
        const stored = await getOutboxCommand(db, queued.id);
        assert.equal(sends, 1);
        assert.equal(stored.status, "reconciling");
        assert.equal(stored.providerReference, "wamid.once");
      } finally { await db.close(); }
    });
  }
}

test("a direct-mode inbox reply is not sent again when the inbox completion is lost", { timeout: 60_000 }, async () => {
  const db = await queueDb();
  try {
    let sends = 0;
    const provider: WhatsAppProvider = { ...mockWhatsAppProvider, sendMessage: () => ({ providerMessageId: `wamid.direct-${++sends}`, rawPayload: {} }) };
    const rawBody = JSON.stringify({ eventId: "direct-loss", providerMessageId: "wamid-in-direct", fromPhoneNumber: "+2348000000001", messageType: "text", body: "hello" });
    const receipt = await receiveWhatsAppCallback(db, { provider, rawBody, signature: createMockWhatsAppSignature(rawBody), now: NOW });
    await killOnWrite(db, "inbox_events", "completed", "statement");
    const handlers = createRuntimeWorkerHandlers(db, {
      whatsappProvider: provider, paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider,
      conversationPlanner: mockConversationPlanner, whatsappDeliveryMode: "direct", paymentDeliveryMode: "outbox",
      logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: true,
    });
    await runDurableWorkerOnce(db, handlers, { now: NOW });
    const first = sends;
    await runDurableWorkerOnce(db, handlers, { now: LATER });
    assert.ok(first > 0, "the direct reply must have been sent");
    assert.equal(sends, first);
    assert.equal((await getInboxEvent(db, receipt.event.id)).status, "dead_letter");
  } finally { await db.close(); }
});

test("a pool connection timeout after a direct reply does not send it again", { timeout: 60_000 }, async () => {
  await withEnv({ POSTGRES_POOL_MAX: "2", POSTGRES_CONNECT_TIMEOUT_MS: "2000" }, async () => {
    const db = await queueDb();
    // Captured outside the worker's advisory lock, so blockers take their own pool clients.
    const outside = AsyncLocalStorage.snapshot();
    const blockers: Promise<unknown>[] = [];
    try {
      const { event } = await receiveInboxEvent(db, {
        provider: "meta", eventType: "whatsapp_message", providerEventId: "exhausted", conversationKey: "chat-exhausted", payload: {}, now: NOW,
      });
      let sends = 0;
      const handlers = {
        outbox: () => undefined,
        inbox: () => {
          sends += 1;
          if (sends > 1) return;
          for (let index = 0; index < 2; index += 1) blockers.push(outside(() => db.transaction(async () => { await delay(3_000); })));
        },
      };
      await runDurableWorkerOnce(db, handlers, { now: NOW });
      await Promise.all(blockers);
      await runDurableWorkerOnce(db, handlers, { now: LATER });
      assert.equal(sends, 1);
      assert.equal((await getInboxEvent(db, event.id)).status, "dead_letter");
    } finally { await db.close(); }
  });
});

for (const at of ["statement", "commit"] as const) {
  test(`scheduled work that sent before its completion ${at} was lost does not send again`, { timeout: 60_000 }, async () => {
    const db = await queueDb();
    try {
      const now = new Date().toISOString();
      const { command } = await enqueueOutboxCommand(db, {
        domain: "neo-core", commandType: "neo_scheduled_action", aggregateType: "s", aggregateId: "sched",
        idempotencyKey: "sched:send", orderingSequence: 0, provider: "internal", payload: {}, now,
      });
      await killOnWrite(db, "outbox_commands", "completed", at);
      let sends = 0;
      const handlers = {
        inbox: () => undefined, outbox: () => undefined,
        scheduledOutbox: { lockScope: async () => {}, recordFailure: async () => {}, execute: async () => { sends += 1; } },
      };
      await runDurableWorkerOnce(db, handlers);
      await runDurableWorkerOnce(db, handlers, { now: LATER });
      assert.equal(sends, 1);
      assert.equal((await getOutboxCommand(db, command.id)).status, "dead_letter");
    } finally { await db.close(); }
  });
}

test("shutdown waits for an in-flight send, so a restart does not send it again", { timeout: 90_000 }, async () => {
  const schema = `shutdown_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(databaseUrl, { schema, dropSchemaOnClose: false });
  let restarted: AppDatabase | undefined;
  try {
    await runMigrations(db);
    let sends = 0;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    const provider: WhatsAppProvider = {
      ...mockWhatsAppProvider,
      // Longer than a five second shutdown grace, shorter than the ten second provider timeout.
      sendMessage: async () => { sends += 1; started(); await delay(6_000); return { providerMessageId: "wamid.slow", rawPayload: {} }; },
    };
    const command = await enqueueSend(db, {
      provider: provider.name, now: new Date().toISOString(),
      payload: { message: { toPhoneNumber: "+2348000000001", messageType: "text", body: "hi" } },
    });
    const server = createAppServer({ db, env: readEnv({ APP_ENV: "test", APP_URL: "http://127.0.0.1:3000", DATABASE_URL: databaseUrl }), whatsappProvider: provider, uploadStorage: { async get() { return Buffer.alloc(0); }, async put() {}, async remove() {} } });
    const closed = new Promise<void>((resolve) => server.once("close", () => resolve()));
    await sending;
    server.close();
    await closed;
    await db.close();

    restarted = openDatabase(databaseUrl, { schema, dropSchemaOnClose: true });
    await runDurableWorkerOnce(restarted, {
      inbox: () => undefined, outbox: () => { sends += 1; return { providerReference: "wamid.again" }; },
    }, { now: new Date(Date.now() + 120_000).toISOString() });
    assert.equal(sends, 1);
    assert.equal((await getOutboxCommand(restarted, command.id)).status, "completed");
  } finally {
    await db.close();
    await (restarted ?? openDatabase(databaseUrl, { schema, dropSchemaOnClose: true })).close();
  }
});

test("a durable command whose connection is lost before its marker commits retries; after it, it reconciles", { timeout: 60_000 }, async () => {
  const db = await queueDb();
  try {
    for (const [name, mark, error] of [
      ["before", false, new Error("Connection terminated unexpectedly")],
      ["before-unknown", false, new TransactionOutcomeUnknownError()],
      ["after", true, new Error("Connection terminated unexpectedly")],
    ] as const) {
      const { command } = await enqueueOutboxCommand(db, {
        tenantId: "sandbox", domain: "neo-workspace", commandType: NEO_PROVIDER_CAPABILITY, aggregateType: "item",
        aggregateId: name, idempotencyKey: name, orderingSequence: 0, provider: "sandbox", payload: {}, now: NOW,
      });
      const result = await runDurableWorkerOnce(db, {
        inbox: () => undefined,
        outbox: async (claimed) => {
          if (mark) assert.equal(await markDurableOutboxDispatchStarted(db, claimed, NOW, "2026-07-14T10:00:20.000Z"), true);
          throw error;
        },
      }, { now: NOW });
      assert.equal(result.outbox?.id, command.id);
      assert.equal(result.outbox?.status, mark ? "reconciling" : "retry", name);
    }
  } finally { await db.close(); }
});

test("a certification check lost before the send retries without sending or reconciling", { timeout: 60_000 }, async () => {
  const db = await queueDb();
  try {
    let sends = 0;
    const raw: WhatsAppProvider = { ...mockWhatsAppProvider, sendMessage: () => ({ providerMessageId: `wamid.${++sends}`, rawPayload: {} }) };
    const lost = new Proxy({} as AppDatabase, { get: () => async () => { throw new Error("Connection terminated unexpectedly"); } });
    const provider = createCertifiedWhatsAppProvider(lost, raw, { required: true, target: {
      environment: "staging", capability: "whatsapp", provider: "meta", adapterVersion: "v1", credentialVersion: "staging-v1",
      callbackUrl: "https://example.test/webhooks/whatsapp",
    } });
    const command = await enqueueSend(db, { provider: provider.name, payload: { message: { toPhoneNumber: "+2348000000001", messageType: "text", body: "hi" } } });
    await runDurableWorkerOnce(db, {
      inbox: () => undefined,
      outbox: (claimed) => deliverWhatsAppOutboxCommand(db, claimed as typeof claimed & { payload: WhatsAppSendCommandPayload }, provider),
    }, { now: NOW });
    assert.equal(sends, 0);
    assert.equal((await getOutboxCommand(db, command.id)).status, "retry");
    assert.equal(await claimNextOutboxCommand(db, "early", { now: NOW }), undefined);
  } finally { await db.close(); }
});

test("waiting for an advisory lock is not limited by the query time budget", { timeout: 60_000 }, async () => {
  await withEnv({ POSTGRES_QUERY_TIMEOUT_MS: "2000" }, async () => {
    const db = openTestDatabase();
    try {
      const key = randomUUID();
      for (const waiter of [
        () => db.withAdvisoryLock(key, () => "acquired"),
        () => db.transaction(() => db.withAdvisoryLock(key, () => "acquired")),
      ]) {
        let holding!: () => void;
        const held = new Promise<void>((resolve) => { holding = resolve; });
        const holder = db.withAdvisoryLock(key, async () => { holding(); await delay(3_000); });
        await held;
        assert.equal(await waiter(), "acquired");
        await holder;
      }
    } finally { await db.close(); }
  });
});

test("a failed unlock hides neither the action's result nor its unknown commit outcome", { timeout: 60_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(databaseUrl);
  const killLockBackend = async () => {
    const pid = Number((await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
    await observer.queryOne("SELECT pg_terminate_backend($1, 5000)", [pid]);
  };
  try {
    assert.equal(await db.withAdvisoryLock("unlock-ok", async () => { await killLockBackend(); return "done"; }), "done");
    const unknown = new TransactionOutcomeUnknownError();
    await assert.rejects(db.withAdvisoryLock("unlock-unknown", async () => { await killLockBackend(); throw unknown; }), (error) => error === unknown);
    assert.equal((await db.tryWithAdvisoryLock!("unlock-try", async () => { await killLockBackend(); return "done"; }))?.value, "done");
    assert.equal(await db.withAdvisoryLock("unlock-ok", () => "again"), "again");
  } finally {
    await db.close();
    await observer.close();
  }
});

test("calls after the database worker stops reject instead of hanging", { timeout: 60_000 }, async () => {
  const post = Worker.prototype.postMessage;
  let worker: Worker | undefined;
  Worker.prototype.postMessage = function (this: Worker, ...args: Parameters<Worker["postMessage"]>) { worker = this; post.apply(this, args); };
  const db = openTestDatabase();
  try { await db.query("SELECT 1"); }
  finally { Worker.prototype.postMessage = post; }
  await worker!.terminate();
  const outcome = await Promise.race([
    db.query("SELECT 1").then(() => "resolved", () => "rejected"),
    delay(3_000).then(() => "hung"),
  ]);
  assert.equal(outcome, "rejected");
  await db.close();
});

test("invalid or oversized PostgreSQL pool settings are rejected", async () => {
  const base = { APP_ENV: "test", DATABASE_URL: databaseUrl };
  for (const [name, value] of [
    ["POSTGRES_QUERY_TIMEOUT_MS", "soon"], ["POSTGRES_QUERY_TIMEOUT_MS", "3000000000"], ["POSTGRES_CONNECT_TIMEOUT_MS", "-1"],
    ["POSTGRES_IDLE_TIMEOUT_MS", "1.5"], ["POSTGRES_STATEMENT_TIMEOUT_MS", "1e12"], ["POSTGRES_SHUTDOWN_TIMEOUT_MS", "0"],
    ["POSTGRES_POOL_MAX", "0"], ["POSTGRES_POOL_MAX", "100000"],
  ] as const) {
    assert.throws(() => readEnv({ ...base, [name]: value }), new RegExp(name), `${name}=${value}`);
    await withEnv({ [name]: value }, () => assert.throws(() => openDatabase(databaseUrl), new RegExp(name)));
  }
  assert.doesNotThrow(() => readEnv({ ...base, POSTGRES_QUERY_TIMEOUT_MS: "0", POSTGRES_POOL_MAX: "20" }));
});
