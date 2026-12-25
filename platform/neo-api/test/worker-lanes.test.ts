import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { mockConversationPlanner, sendWhatsAppMessage } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { createWorkerLanes, enqueueOutboxCommand, getInboxEvent, getOutboxCommand, receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

function openGate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(done: () => boolean) {
  for (const deadline = Date.now() + 10_000; !done(); await delay(10)) assert.ok(Date.now() < deadline, `timed out waiting for ${done}`);
}

async function bounded<T>(pass: Promise<T>): Promise<T> {
  return await Promise.race([pass, delay(5_000, undefined, { ref: false }).then(() => assert.fail("a pass is waiting on work another lane holds"))]);
}

const START = "2026-12-20T10:00:00.000Z";
const LEASE_LAPSED = "2026-12-20T10:01:00.000Z";

test("lanes never share a conversation or aggregate, even after its lease lapses", { timeout: 60_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const gate = openGate();
  try {
    const openLane = createWorkerLanes(4);
    const receive = async (id: string, conversationKey: string) => (await receiveInboxEvent(db, {
      provider: "mock", eventType: "whatsapp_message", providerEventId: id, conversationKey, payload: {}, occurredAt: START, now: START,
    })).event.id;
    const enqueue = async (id: string, aggregateId: string, orderingSequence: number) => (await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send", aggregateType: "conversation", aggregateId, payload: {}, idempotencyKey: id, orderingSequence, provider: "mock", now: `2026-12-20T09:59:0${orderingSequence}.000Z`,
    })).command.id;
    const [first, second, other] = [await receive("a1", "a"), await receive("a2", "a"), await receive("b1", "b")];
    const [firstSend, secondSend, otherSend] = [await enqueue("s1", "a", 0), await enqueue("s2", "a", 1), await enqueue("s3", "b", 2)];
    const handled: string[] = [];
    const work = async ({ id }: { id: string }) => { handled.push(id); if (id === first || id === firstSend) await gate.promise; };
    const run = async (now: string) => {
      const lane = openLane();
      try { await runDurableWorkerOnce(db, { inbox: work, outbox: work }, { workerId: "one-process", now, lane }); } finally { lane.close(); }
    };

    const slowInbox = run(START);
    await until(() => handled.includes(first));
    const slowSend = run(START);
    await until(() => handled.includes(firstSend));
    assert.deepEqual(handled, [first, other, firstSend]);
    await bounded(run(LEASE_LAPSED));
    await bounded(run(LEASE_LAPSED));
    assert.deepEqual(handled, [first, other, firstSend, otherSend], "held work and what follows it must wait");
    assert.equal((await getInboxEvent(db, first)).attempts, 1);

    gate.resolve();
    await Promise.all([slowInbox, slowSend]);
    for (let pass = 0; pass < 3; pass += 1) await run(LEASE_LAPSED);
    assert.equal(handled.filter((id) => id === first).length, 1);
    assert.ok(handled.includes(second) && handled.includes(secondSend));
    assert.equal((await getOutboxCommand(db, secondSend)).status, "completed");
  } finally {
    gate.resolve();
    await db.close();
  }
});

test("slow work of one kind always leaves a lane for the other", { timeout: 60_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const gate = openGate();
  try {
    const openLane = createWorkerLanes(3);
    let sending = 0;
    let handled = 0;
    const handlers = { inbox: () => { handled += 1; }, outbox: async () => { sending += 1; await gate.promise; } };
    for (let index = 0; index < 4; index += 1) await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send", aggregateType: "conversation", aggregateId: `c${index}`, payload: {}, idempotencyKey: `c${index}`, orderingSequence: 0, provider: "mock",
    });
    const stuck = [openLane(), openLane()].map((lane) => runDurableWorkerOnce(db, handlers, { lane }));
    await until(() => sending === 2);
    const free = openLane();
    await receiveInboxEvent(db, { provider: "mock", eventType: "whatsapp_message", providerEventId: "m1", conversationKey: "m1", payload: {} });
    const pass = await bounded(runDurableWorkerOnce(db, handlers, { lane: free }));
    assert.equal(handled, 1);
    assert.equal(pass.outbox, undefined);
    assert.equal(sending, 2);
    gate.resolve();
    await Promise.all(stuck);
  } finally {
    gate.resolve();
    await db.close();
  }
});

test("server lanes keep one sweep at a time, serve HTTP while busy, and drain before closing", { timeout: 60_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const sweepGate = openGate();
  const planGate = openGate();
  let sweeps = 0;
  let activeSweeps = 0;
  let mostActiveSweeps = 0;
  const query = db.query.bind(db);
  db.query = (async (sql: string, params?: unknown[]) => {
    if (!sql.includes("FROM neo_communication_campaigns c")) return await query(sql, params);
    sweeps += 1;
    mostActiveSweeps = Math.max(mostActiveSweeps, ++activeSweeps);
    try { await sweepGate.promise; return await query(sql, params); } finally { activeSweeps -= 1; }
  }) as typeof db.query;
  let planning = 0;
  const states: boolean[] = [];
  const server = createAppServer({
    db, env: readEnv({ APP_ENV: "test", DATABASE_URL: "postgresql://unused:unused@127.0.0.1:5432/unused", WORKER_LANES: "3" }), whatsappProvider: mockWhatsAppProvider,
    conversationPlanner: { ...mockConversationPlanner, async plan(input) { planning += 1; await planGate.promise; return await mockConversationPlanner.plan(input); } },
    onWorkerStateChange: (running) => { states.push(running); },
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await until(() => sweeps === 1);
    // Longer than the one-second sweep interval, with two lanes free to start another sweep.
    await delay(1_600);
    assert.equal(sweeps, 1, "a slow sweep must not start again beside itself");
    for (let index = 0; index < 3; index += 1) {
      const rawBody = JSON.stringify({ eventId: `lane-${index}`, providerMessageId: `lane-${index}`, fromPhoneNumber: `+234800000010${index}`, messageType: "text", body: "I need rice" });
      await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
    }
    await until(() => planning === 2);
    await delay(600);
    assert.equal(planning, 2, "two of three lanes may run inbox handlers");
    assert.equal(states.at(-1), true);
    assert.equal(states.filter(Boolean).length - states.filter((running) => !running).length, 1);
    const { port } = server.address() as AddressInfo;
    assert.equal((await fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(2_000) })).status, 200);
    sweepGate.resolve();
    await until(() => sweeps >= 2);
    assert.equal(mostActiveSweeps, 1);

    let closed = false;
    const closing = new Promise<void>((resolve) => server.close(() => { closed = true; resolve(); }));
    await delay(100);
    assert.equal(closed, false, "close waits for every lane");
    planGate.resolve();
    await closing;
    assert.equal(planning, 2, "nothing new starts during shutdown");
    assert.equal(states.at(-1), false);
    assert.deepEqual(await query("SELECT status, COUNT(*)::int AS count FROM inbox_events GROUP BY status ORDER BY status"),
      [{ status: "completed", count: 2 }, { status: "pending", count: 1 }]);
  } finally {
    sweepGate.resolve();
    planGate.resolve();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});

test("a pass that fails lets go of its conversation", { timeout: 60_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const execute = db.execute.bind(db);
  let failures = 0;
  // Neither the result nor the failure of the first message can be saved, so its pass throws while it holds the conversation.
  db.execute = async (sql, params) => {
    if (failures < 2 && /UPDATE inbox_events SET status = ('completed'|\$1)/.test(sql)) { failures += 1; throw new Error("database unavailable"); }
    return await execute(sql, params);
  };
  const server = createAppServer({
    db, env: readEnv({ APP_ENV: "test", DATABASE_URL: "postgresql://unused:unused@127.0.0.1:5432/unused", WORKER_LANES: "3" }),
    whatsappProvider: mockWhatsAppProvider, conversationPlanner: mockConversationPlanner,
  });
  try {
    const rawBody = JSON.stringify({ eventId: "failed-pass", providerMessageId: "failed-pass", fromPhoneNumber: "+2348000000198", messageType: "text", body: "I need rice" });
    await receiveWhatsAppCallback(db, { provider: mockWhatsAppProvider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
    await until(() => failures === 2);
    await execute("UPDATE inbox_events SET lease_expires_at = $1", [START]);
    let status: string | undefined;
    for (const deadline = Date.now() + 10_000; status !== "completed"; await delay(20)) {
      assert.ok(Date.now() < deadline, `the message is still ${status}`);
      status = (await db.queryOne<{ status: string }>("SELECT status FROM inbox_events"))?.status;
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  }
});

test("two first messages to one number at the same moment share one chat", { timeout: 60_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const other = openDatabase(testPostgresDatabaseUrl(), { schema: (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name, dropSchemaOnClose: false });
  try {
    const send = (session: typeof db, body: string) => sendWhatsAppMessage(session, { toPhoneNumber: "+2348000000199", messageType: "text", body });
    let second!: ReturnType<typeof send>;
    let ended = false;
    let waited = false;
    const first = await other.transaction(async (session) => {
      const sent = await send(session, "first");
      second = send(db, "second");
      second.catch(() => undefined).finally(() => { ended = true; });
      while (!ended && !waited) {
        waited = Boolean(await session.queryOne("SELECT 1 AS blocked FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1"));
        if (!waited) await delay(5);
      }
      return sent;
    });
    assert.equal((await second).session.id, first.session.id);
    assert.ok(waited, "the second message must have waited for the first");
    assert.deepEqual(await db.query("SELECT (SELECT COUNT(*)::int FROM chat_sessions) AS chats, (SELECT COUNT(*)::int FROM message_events) AS messages"), [{ chats: 1, messages: 2 }]);
  } finally {
    await other.close();
    await db.close();
  }
});
