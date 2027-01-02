import "./support/block-network";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { mockConversationPlanner, sendWhatsAppMessage } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { createAppServer } from "../src/entry/dev-server";
import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { claimNextOutboxCommand, createWorkerLanes, enqueueOutboxCommand, getInboxEvent, getOutboxCommand, receiveInboxEvent, runDurableWorkerOnce } from "../src/shared/durable-queue";
import { readEnv } from "../src/shared/env";
import { createOutboxWhatsAppProvider, receiveWhatsAppCallback } from "../src/shared/provider-runtime";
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

test("lanes never share a conversation or aggregate, even after its lease lapses", { timeout: 180_000 }, async () => {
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

test("lanes never write to one person at the same time, however a command names them", { timeout: 180_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  let gate = openGate();
  const passes: Array<Promise<unknown>> = [];
  try {
    const phone = "+2348010000001";
    // The rows that name the person by ID. Their own parents do not matter here, so foreign keys are off.
    await db.transaction(async (tx) => {
      await tx.execute("SET LOCAL session_replication_role = replica");
      await tx.execute("INSERT INTO users (id, phone_number, roles_json, created_at, updated_at) VALUES ('user', $1, '[]', $2, $2)", [phone, START]);
      await tx.execute("INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at) VALUES ('renter', 'neo-homes', $1, 'whatsapp', $2, $2)", [phone, START]);
      await tx.execute("INSERT INTO neo_notification_deliveries (id, participant_id, route_id, outbox_id, created_at, updated_at) VALUES ('d', 'user', 'r', 'pending', $1, $1)", [START]);
      await tx.execute(`INSERT INTO neo_application_messages (id, workspace_id, instance_id, submission_id, recipient_user_id, channel, purpose, template_id, occurrence_key, outbox_id, status, estimated_minor_units, currency, created_at)
        VALUES ('m', 'w', 'i', 's', 'user', 'whatsapp', 'p', 't', 'o', 'pending', 'queued', 0, 'NGN', $1)`, [START]);
    });
    const { event } = await receiveInboxEvent(db, { provider: "mock", eventType: "whatsapp_message", providerEventId: "source", conversationKey: "source", payload: { fromPhoneNumber: phone }, now: START });
    const waiting: Array<[string, Parameters<typeof enqueueOutboxCommand>[1]["commandType"], unknown]> = [
      ["a chat reply", "whatsapp_send", { message: { toPhoneNumber: phone, body: "Hello" } }],
      ["an alert, with the number written another way", "domain_notification", { toPhoneNumber: "08010000001" }],
      ["an introduction", "domain_notification", { kind: "introduction", recipientParticipantId: "renter" }],
      ["a registration reply", "whatsapp_send", { kind: "registration", sourceId: event.id }],
      ["a notification", "neo_notification", { deliveryId: "d" }],
      ["a programme message", "neo_application_message", { messageId: "m" }],
      // Everybody else comes later in the queue. A number in the text does not make a message that person's.
      ...Array.from({ length: 6 }, (_, index): [string, "whatsapp_send", unknown] => [`somebody else ${index}`, "whatsapp_send",
        { message: { toPhoneNumber: `+234802000000${index}`, body: `Call ${phone} or send "toPhoneNumber":"${phone}"` } }]),
    ];
    for (const [index, [name, commandType, payload]] of waiting.entries()) {
      const { command } = await enqueueOutboxCommand(db, { commandType, payload, aggregateType: "test", aggregateId: name, idempotencyKey: name, orderingSequence: 0, provider: "mock", now: `2026-12-20T09:59:${10 + index}.000Z` });
      if (commandType === "neo_notification") await db.execute("UPDATE neo_notification_deliveries SET outbox_id = $1", [command.id]);
      if (commandType === "neo_application_message") await db.execute("UPDATE neo_application_messages SET outbox_id = $1", [command.id]);
    }
    const openLane = createWorkerLanes(3);
    const started: string[] = [];
    const run = () => {
      const lane = openLane();
      const pass = runDurableWorkerOnce(db, { inbox: () => {}, notificationsEnabled: true, outbox: async ({ aggregateId }) => {
        started.push(aggregateId);
        if (!aggregateId.startsWith("somebody else")) await gate.promise;
      } }, { now: START, lane }).finally(() => lane.close());
      passes.push(pass);
      return pass;
    };
    for (let index = 0; index < 6; index += 1) {
      gate = openGate();
      const slow = run();
      await until(() => started.length === index * 2 + 1);
      await bounded(run());
      gate.resolve();
      await slow;
    }
    assert.deepEqual(started, Array.from({ length: 6 }, (_, index) => [waiting[index]![0], `somebody else ${index}`]).flat(), "one message at a time, in queue order, and nobody else waits");
  } finally {
    gate.resolve();
    await Promise.allSettled(passes);
    await db.close();
  }
});

test("worker processes never write to one person or aggregate at the same time, and never wait for each other", { timeout: 180_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const other = openDatabase(testPostgresDatabaseUrl(), { schema: (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name, dropSchemaOnClose: false });
  const enqueue = async (aggregateId: string, second: number, phone?: string, orderingSequence = 0, notBefore?: string, priority?: number) => (await enqueueOutboxCommand(db, {
    commandType: "whatsapp_send", aggregateType: "test", aggregateId, payload: phone ? { message: { toPhoneNumber: phone, body: "Hello" } } : {},
    idempotencyKey: `${aggregateId}-${orderingSequence}`, orderingSequence, provider: "mock", now: `2026-12-20T09:59:1${second}.000Z`, notBefore, priority,
  })).command.id;
  const claim = (from: typeof db, now = START) => claimNextOutboxCommand(from, "worker", { now, busy: [] });
  const set = (id: string, values: string) => other.execute(`UPDATE outbox_commands SET ${values} WHERE id = $1`, [id]);
  try {
    const [first, second, somebodyElse] = [await enqueue("one", 0, "+2348010000001"), await enqueue("two", 1, "08010000001"), await enqueue("three", 2, "+2348020000002")];
    let urgent = "";
    await other.transaction(async (tx) => {
      assert.equal((await claim(tx))?.id, first);
      urgent = await enqueue("urgent", 3, "+2348010000001", 0, undefined, 1);
      // The other process has not committed. It may be stuck, so this claim must not wait for it.
      assert.equal((await bounded(claim(db)))?.id, somebodyElse, "only the person being claimed is passed over");
      assert.equal(await bounded(claim(db)), undefined);
    });
    assert.equal(await claim(db), undefined, "a person the other process writes to must wait");
    await set(urgent, "status = 'completed'");
    assert.equal((await claim(db, LEASE_LAPSED))?.id, first, "a process that died holds its person only until the lease lapses");

    // Another process starts on this person after the search and before the claim.
    await set(first, "status = 'pending', lease_expires_at = NULL");
    const queryOne = db.queryOne.bind(db);
    db.queryOne = (async (sql: string, params?: unknown[]) => {
      const row = await queryOne(sql, params);
      if (sql.includes("AS mine")) await set(second, `status = 'processing', lease_expires_at = '${LEASE_LAPSED}'`);
      return row;
    }) as typeof db.queryOne;
    assert.equal(await claim(db), undefined, "the claim must look again once it holds the person");
    db.queryOne = queryOne;
    await set(second, "status = 'completed'");
    assert.equal((await claim(db))?.id, first);

    // The earlier command of an aggregate comes due while the other process sends the later one.
    const [early, late] = [await enqueue("same", 3, undefined, 0, "2026-12-20T10:00:30.000Z"), await enqueue("same", 4, undefined, 1)];
    assert.equal((await claim(other, "2026-12-20T10:00:15.000Z"))?.id, late);
    await set(first, "status = 'completed'");
    assert.equal(await claim(db, "2026-12-20T10:00:29.000Z"), undefined);
    await set(late, "lease_expires_at = '2026-12-20T10:02:00.000Z'");
    await set(somebodyElse, "status = 'completed'");
    assert.equal(await claim(db, "2026-12-20T10:00:31.000Z"), undefined, "an aggregate the other process works on must wait");
    await set(late, "status = 'completed'");
    assert.equal((await claim(db, "2026-12-20T10:00:31.000Z"))?.id, early);
  } finally {
    await other.close();
    await db.close();
  }
});

test("slow work of one kind always leaves a lane for the other", { timeout: 180_000 }, async () => {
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

test("server lanes keep one sweep at a time, serve HTTP while busy, and drain before closing", { timeout: 180_000 }, async () => {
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

test("a pass that fails lets go of its conversation", { timeout: 180_000 }, async () => {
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

test("two first messages to one number at the same moment share one chat", { timeout: 180_000 }, async () => {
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

test("lanes claim one after another, and a failed claim does not stop the next", { timeout: 180_000 }, async () => {
  const [one, two, three] = [1, 2, 3].map(createWorkerLanes(4));
  const gate = openGate();
  const busySeen: string[][] = [];
  const next = (id: string, wait?: Promise<void>) => async (busy: string[] = []) => { busySeen.push(busy); await wait; return id; };
  const first = one!.claim("inbox", next("a", gate.promise), (id) => id);
  const second = two!.claim("inbox", next("b"), (id) => id);
  await delay(50);
  assert.equal(busySeen.length, 1, "the second claim must wait for the first");
  gate.resolve();
  assert.deepEqual([await first, await second], ["a", "b"]);
  assert.deepEqual(busySeen, [[], ["a"]], "the second claim must know what the first one took");
  await assert.rejects(two!.claim("inbox", async () => { throw new Error("database unavailable"); }, String), /database unavailable/);
  assert.equal(await bounded(three!.claim("inbox", next("c"), (id) => id)), "c");
  await createWorkerLanes(1)().claim("outbox", async (busy) => { assert.deepEqual(busy, [], "one lane still looks at other processes"); return "d"; }, String);
});

test("a server runs as many pieces of work at once as it has lanes, and none while paused", { timeout: 180_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  try {
    for (const lanes of [1, 3]) {
      const gate = openGate();
      let running = 0;
      let paused = true;
      let checks = 0;
      const states: boolean[] = [];
      const work = async () => { running += 1; await gate.promise; };
      const provider = { ...mockWhatsAppProvider, async sendMessage(message: Parameters<typeof mockWhatsAppProvider.sendMessage>[0]) { await work(); return await mockWhatsAppProvider.sendMessage(message); } };
      for (let index = 0; index < 4; index += 1) {
        const id = `cap-${lanes}-${index}`;
        const rawBody = JSON.stringify({ eventId: id, providerMessageId: id, fromPhoneNumber: `+23480000002${lanes}${index}`, messageType: "text", body: "I need rice" });
        await receiveWhatsAppCallback(db, { provider, rawBody, signature: createMockWhatsAppSignature(rawBody) });
        await createOutboxWhatsAppProvider(db, provider, { sourceEventId: id, aggregateId: id, traceId: id }).sendMessage({ toPhoneNumber: `+23480000003${lanes}${index}`, messageType: "text", body: "Hello" });
      }
      const server = createAppServer({
        db, env: readEnv({ APP_ENV: "test", DATABASE_URL: "postgresql://unused:unused@127.0.0.1:5432/unused", WORKER_LANES: String(lanes) }), whatsappProvider: provider,
        conversationPlanner: { ...mockConversationPlanner, async plan(input) { await work(); return await mockConversationPlanner.plan(input); } },
        workerEnabled: () => { checks += 1; return !paused; }, onWorkerStateChange: (state) => { states.push(state); },
      });
      try {
        await until(() => checks >= 4);
        assert.deepEqual(states, [], "a paused worker opens no lane");
        paused = false;
        await until(() => running === lanes);
        // Four more worker ticks, each of which would open one more lane without the cap.
        await delay(1_100);
        assert.equal(running, lanes);
        paused = true;
        gate.resolve();
        await until(() => states.at(-1) === false);
        // A lane that was handling a message still looks for one send before it stops.
        assert.ok(running <= lanes * 2, "a paused lane finishes its pass and takes no other");
      } finally {
        gate.resolve();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  } finally {
    await db.close();
  }
});

test("a dropped connection retries a message only while nothing was saved", { timeout: 180_000 }, async () => {
  const db = openTestDatabase();
  await runMigrations(db);
  const other = openDatabase(testPostgresDatabaseUrl(), { schema: (await db.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name, dropSchemaOnClose: false });
  const drop = async () => {
    const { pid } = (await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!;
    await other.query("SELECT pg_terminate_backend($1)", [pid]);
    await delay(50);
  };
  const save = (text: string) => db.execute("INSERT INTO saved (text) VALUES ($1)", [text]);
  await db.execute("CREATE TABLE saved (text TEXT)");
  await db.execute(`CREATE FUNCTION drop_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NEW; END $$`);
  await db.execute(`CREATE CONSTRAINT TRIGGER drop_at_commit AFTER INSERT ON saved DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.text = 'at commit') EXECUTE FUNCTION drop_at_commit()`);
  const moments: Record<string, { status: string; drop: () => Promise<unknown> }> = {
    "before any save": { status: "retry", drop: async () => { await drop(); await db.queryOne("SELECT 1"); } },
    "before any save, then a failed note": { status: "retry", drop: async () => { await drop(); try { await save("lost"); } catch { await save("note"); } } },
    "inside a transaction": { status: "retry", drop: () => db.transaction(async () => { await save("rolled back"); await drop(); await db.queryOne("SELECT 1"); }) },
    "hidden by the handler": { status: "retry", drop },
    "after a single write": { status: "dead_letter", drop: async () => { await save("kept"); await drop(); await db.queryOne("SELECT 1"); } },
    "after a transaction": { status: "dead_letter", drop: async () => { await db.transaction(() => save("kept")); await drop(); await db.queryOne("SELECT 1"); } },
    "at the commit": { status: "dead_letter", drop: () => db.transaction(() => save("at commit")) },
  };
  try {
    for (const [name, moment] of Object.entries(moments)) {
      const { event } = await receiveInboxEvent(db, { provider: "mock", eventType: "whatsapp_message", providerEventId: name, conversationKey: name, payload: {}, now: START });
      let runs = 0;
      const pass = (now: string) => runDurableWorkerOnce(db, { inbox: async () => { runs += 1; if (runs === 1) await moment.drop(); }, outbox: () => {} }, { now });
      await pass(START);
      assert.equal((await getInboxEvent(db, event.id)).status, moment.status, name);
      await pass(LEASE_LAPSED);
      assert.deepEqual([(await getInboxEvent(db, event.id)).status, runs], moment.status === "retry" ? ["completed", 2] : ["dead_letter", 1], name);
    }
    assert.deepEqual(await db.query("SELECT text FROM saved"), [{ text: "kept" }, { text: "kept" }]);

    const { event } = await receiveInboxEvent(db, { provider: "mock", eventType: "whatsapp_message", providerEventId: "always", conversationKey: "always", payload: {}, now: START });
    for (let hour = 10; hour < 20; hour += 1) await runDurableWorkerOnce(db, { inbox: drop, outbox: () => {} }, { now: `2026-12-20T${hour}:30:00.000Z` });
    const last = await getInboxEvent(db, event.id);
    assert.deepEqual([last.status, last.attempts], ["dead_letter", last.maxAttempts], "retries end");
  } finally {
    await other.close();
    await db.close();
  }
});
