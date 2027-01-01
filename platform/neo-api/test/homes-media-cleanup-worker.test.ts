import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createAppServer } from "../src/entry/dev-server";
import { openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { readEnv } from "../src/shared/env";
import { createOutboxWhatsAppProvider } from "../src/shared/provider-runtime";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";

for (const lanes of ["1", "3"]) test(`with ${lanes} worker lane(s), a reply sends while Homes cleanup is busy and shutdown waits for it`, async (t) => {
  const db = openTestDatabase();
  t.after(() => db.close());
  await runMigrations(db);
  await db.execute(`INSERT INTO homes_media_cleanup (storage_key, tenant_id, media_id, created_at)
    VALUES ('old-photo', 'neo-homes', 'photo', '2020-01-01T00:00:00.000Z')`);
  let started!: () => void;
  const removing = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const removals: string[] = [];
  const states: boolean[] = [];
  const server = createAppServer({
    db, env: readEnv({ APP_ENV: "test", PROCESS_ROLE: "worker", WORKER_LANES: lanes, DATABASE_URL: testPostgresDatabaseUrl() }),
    onWorkerStateChange: running => states.push(running),
    uploadStorage: {
      async get() { throw new Error("unexpected read"); },
      async put() { throw new Error("unexpected write"); },
      async remove(key) { removals.push(key); started(); await blocked; },
    },
  });
  let closed = false;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>(resolve => server.close(() => { closed = true; resolve(); }));
  try {
    await Promise.race([removing, delay(5000, undefined, { ref: false })]);
    assert.deepEqual(removals, ["old-photo"]);
    const queue = createOutboxWhatsAppProvider(db, mockWhatsAppProvider, {
      sourceEventId: "while-cleaning-" + lanes, aggregateId: "+2348000000001", traceId: "while-cleaning-" + lanes,
    });
    const queued = await queue.sendMessage({ toPhoneNumber: "+2348000000001", messageType: "text", body: "Received" });
    const delivered = () => db.queryOne(
      "SELECT id FROM outbox_commands WHERE 'outbox:' || id = $1 AND status='completed' AND provider_reference LIKE 'mock_whatsapp_%'",
      [queued.providerMessageId],
    );
    for (let i = 0; i < 100 && !await delivered(); i++) await delay(20);
    assert.ok(await delivered(), "reply should finish before storage is released");
    void close();
    await delay(50);
    assert.equal(closed, false);
    assert.ok(!states.includes(false), "busy until cleanup ends");
  } finally {
    release();
    await close();
  }
  assert.equal(states.at(-1), false);
  assert.equal(states.filter((running) => !running).length, 1);
  assert.deepEqual(removals, ["old-photo"]);
  assert.deepEqual(await db.query("SELECT storage_key FROM homes_media_cleanup"), []);
});
