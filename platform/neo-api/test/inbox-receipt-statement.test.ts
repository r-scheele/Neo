import "./support/block-network";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";

import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { receiveInboxEvent } from "../src/shared/durable-queue";
import { CHANNEL_ROUTE_SCHEMA_VERSION, createChannelRouteDirectory, defineChannelRoute } from "../src/shared/platform/channel-routing";
import { receiveWhatsAppCallback } from "../src/shared/provider-runtime";
import { createMetaWhatsAppProvider } from "../src/shared/whatsapp-provider";

const NOW = "2026-12-27T10:00:00.000Z";
const provider = { ...createMetaWhatsAppProvider({ appSecret: "s", accessToken: "x", phoneNumberId: "phone-commerce" }), verifyWebhookSignature: () => true };
const channelRoutes = createChannelRouteDirectory(defineChannelRoute({
  schemaVersion: CHANNEL_ROUTE_SCHEMA_VERSION, routeId: "commerce-primary", channel: "whatsapp", provider: "meta", accountId: "waba-commerce", addressId: "phone-commerce",
  tenantId: "neo", domain: "commerce", environment: "test", eventContractVersion: "neo-commerce-provider-events-v1", turnContractVersion: "neo-commerce-whatsapp-turn-v1",
  operationalProfile: {
    displayAddress: "+2348012345678", credentialProfileId: "credential", credentialVersion: "test-a", featureProfileId: "feature",
    templateProfileId: "templates", flowProfileId: "flows", evidenceProfileId: "evidence",
  },
  enabled: true,
}));

type Message = { id: string; from: string; body: string };
const deliver = (db: AppDatabase, ...messages: Message[]) => receiveWhatsAppCallback(db, {
  provider, signature: "x", channelRoutes, environment: "test", now: NOW,
  rawBody: JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "waba-commerce", changes: [{ field: "messages", value: {
    messaging_product: "whatsapp", metadata: { phone_number_id: "phone-commerce" },
    messages: messages.map(({ id, from, body }) => ({ id, from, timestamp: String(Date.parse(NOW) / 1000 - 5), type: "text", text: { body } })),
  } }] }] }),
});
const eventId = (id: string) => `commerce-primary:${id}`;
const nextNumber = async (db: AppDatabase) => (await db.queryOne<{ next: number }>("SELECT next_value AS next FROM queue_sequences WHERE name = 'inbox_receipt'"))!.next;
const stored = async (db: AppDatabase) => (await db.query<{ id: string }>("SELECT provider_event_id AS id FROM inbox_events ORDER BY receipt_order")).map((row) => row.id);

/** Records every statement, and whether it ran inside a transaction. */
function recording(db: AppDatabase, log: { sql: string; inTransaction: boolean }[], inTransaction = false): AppDatabase {
  return new Proxy(db, { get(target, key) {
    if (key === "transaction") return (action: (tx: AppDatabase) => unknown, options?: never) => target.transaction((tx) => action(recording(tx, log, true)), options);
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (key !== "query" && key !== "queryOne" && key !== "execute") return value.bind(target);
    return (sql: string, params?: unknown[]) => { log.push({ sql, inTransaction }); return value.call(target, sql, params); };
  } });
}

async function withDatabase(run: (db: AppDatabase) => Promise<void>) {
  const db = openTestDatabase();
  try { await runMigrations(db); await run(db); } finally { await db.close(); }
}

test("a message, its number and its notification facts are stored by one statement outside any transaction", () => withDatabase(async (db) => {
  const log: { sql: string; inTransaction: boolean }[] = [];
  const receiptStatements = () => log.splice(0).filter(({ sql }) => /inbox_events|queue_sequences|INSERT INTO neo_notification_ingress/.test(sql));
  const first = await deliver(recording(db, log), { id: "one", from: "2348030000001", body: "stop price alerts" });
  assert.equal(first.duplicate, false);
  assert.deepEqual(receiptStatements().map((entry) => entry.inTransaction), [false]);
  assert.deepEqual(await db.query("SELECT receipt_order, phone, route_id, window_at, command, purpose FROM neo_notification_ingress WHERE inbox_event_id = $1", [first.event.id]), [{
    receipt_order: first.event.receiptOrder, phone: "+2348030000001", route_id: "commerce-primary", window_at: new Date(Date.parse(NOW) - 5_000),
    command: "stop_purpose", purpose: "price_drop_alerts",
  }]);

  const before = await nextNumber(db);
  const again = await deliver(recording(db, log), { id: "one", from: "2348030000001", body: "stop price alerts" });
  assert.deepEqual([again.duplicate, again.event], [true, first.event]);
  assert.equal(receiptStatements().length, 1);
  assert.equal(await nextNumber(db), before);
}));

test("a copy that waits behind the first delivery returns the stored message and uses no number", { timeout: 60_000 }, () => withDatabase(async (db) => {
  const before = await nextNumber(db);
  // Bound here, so the copy runs on its own connection and has to wait for the number the transaction holds.
  const deliverCopy = AsyncLocalStorage.bind(() => deliver(db, { id: "same", from: "2348030000002", body: "hi" }));
  let copy!: ReturnType<typeof deliver>;
  await db.transaction(async (tx) => {
    await receiveInboxEvent(tx, { provider: "meta", eventType: "whatsapp_message", providerEventId: eventId("same"), conversationKey: "k", payload: { first: true }, now: NOW });
    copy = deliverCopy();
    const waiting = "SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))";
    while (!(await tx.queryOne(waiting))) await new Promise((resolve) => setTimeout(resolve, 5));
  });
  const received = await copy;
  assert.equal(received.duplicate, true);
  assert.deepEqual(received.event.payload, { first: true });
  assert.deepEqual(await stored(db), [eventId("same")]);
  assert.equal(await nextNumber(db), before + 1);
  assert.equal((await db.query("SELECT 1 FROM neo_notification_ingress")).length, 0);
}));

test("numbers become visible in order while many webhooks arrive, and one webhook keeps its own order", () => withDatabase(async (db) => {
  const first = await nextNumber(db);
  let arriving = true;
  const holes: unknown[] = [];
  const watch = (async () => {
    while (arriving) {
      const seen = (await db.queryOne<{ count: number; last: number | null }>("SELECT COUNT(*)::int AS count, MAX(receipt_order) AS last FROM inbox_events"))!;
      if (seen.last !== null && seen.last - first + 1 !== seen.count) holes.push(seen);
    }
  })();
  await Promise.all(Array.from({ length: 30 }, (_, index) => {
    const from = `23480310000${String(index).padStart(2, "0")}`;
    return deliver(db, { id: `${index}.a`, from, body: "a" }, { id: `${index}.b`, from, body: "b" });
  }));
  arriving = false;
  await watch;
  assert.deepEqual(holes, []);
  const order = await stored(db);
  assert.equal(order.length, 60);
  for (let index = 0; index < 30; index += 1) assert.ok(order.indexOf(eventId(`${index}.a`)) < order.indexOf(eventId(`${index}.b`)));
}));

test("a message whose facts cannot be stored leaves nothing behind, fails the webhook and is stored when sent again", () => withDatabase(async (db) => {
  await db.execute(`CREATE FUNCTION refuse_facts() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.phone = '+2348030000666' THEN RAISE EXCEPTION 'facts refused'; END IF; RETURN NEW; END $$`);
  await db.execute("CREATE TRIGGER refuse_facts BEFORE INSERT ON neo_notification_ingress FOR EACH ROW EXECUTE FUNCTION refuse_facts()");
  const before = await nextNumber(db);
  const webhook = [{ id: "before", from: "2348030000003", body: "hi" }, { id: "bad", from: "2348030000666", body: "STOP" }, { id: "after", from: "2348030000003", body: "hi" }];
  await assert.rejects(deliver(db, ...webhook), /facts refused/);
  assert.deepEqual(await stored(db), [eventId("before"), eventId("after")]);
  assert.equal(await nextNumber(db), before + 2);
  await db.execute("DROP TRIGGER refuse_facts ON neo_notification_ingress");
  await deliver(db, ...webhook);
  assert.deepEqual(await stored(db), [eventId("before"), eventId("after"), eventId("bad")]);
  assert.deepEqual(await db.query("SELECT command FROM neo_notification_ingress WHERE phone = '+2348030000666'"), [{ command: "stop_all" }]);
}));
