import assert from "node:assert/strict";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { bindReservedConnection, openDatabase, openTestDatabase, testPostgresDatabaseUrl } from "../src/shared/db";

const code = (expected: string) => (error: Error & { code?: string }) => error.code === expected;
const pidOf = async (db: { queryOne: ReturnType<typeof openTestDatabase>["queryOne"] }) => (await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid;

/** Once killed, neither side hears from the other again, not even that it closed. */
async function breakableNetwork() {
  const target = new URL(testPostgresDatabaseUrl());
  const sockets: Socket[] = [];
  let dead = false;
  const network = createServer((client) => {
    const server = connect(Number(target.port || 5432), target.hostname);
    for (const [from, to] of [[client, server], [server, client]] as const) {
      sockets.push(from);
      from.on("data", (data) => { if (!dead) to.write(data); }).on("error", () => {}).on("close", () => { if (!dead) to.destroy(); });
    }
  });
  await new Promise<void>((resolve) => network.listen(0, "127.0.0.1", resolve));
  const url = new URL(target);
  url.hostname = "127.0.0.1";
  url.port = String((network.address() as AddressInfo).port);
  return {
    url: url.href,
    kill() { dead = true; },
    end() { dead = false; for (const socket of sockets) socket.destroy(); network.close(); },
  };
}

test("work on the reserved connection always ends, and never leaves its transaction open", { timeout: 60_000 }, async (context) => {
  const db = openTestDatabase();
  const observer = openDatabase(testPostgresDatabaseUrl());
  const alive = async (pid: number) => (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pid])).length === 1;
  try {
    await context.test("work that waits outside PostgreSQL fails at its deadline and its connection closes", async () => {
      let pid = 0;
      let finish!: () => void;
      const outside = new Promise<void>((resolve) => { finish = resolve; });
      let late: Promise<unknown> | undefined;
      const work = bindReservedConnection(() => late = db.transaction(async (tx) => {
        pid = await pidOf(tx);
        await tx.execute("CREATE TABLE late_write (id INTEGER)");
        await outside;
        await tx.execute("INSERT INTO late_write VALUES (1)");
      }), 500);
      await assert.rejects(work, code("55P03"));
      for (let i = 0; i < 100 && await alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(await alive(pid), false);
      // The abandoned work can neither write nor disturb the next user of the connection.
      const next = bindReservedConnection(() => db.transaction(async (tx) => {
        const own = await pidOf(tx);
        finish();
        await assert.rejects(late!, code("08006"));
        assert.equal(await pidOf(tx), own);
        assert.equal((await tx.queryOne<{ found: string | null }>("SELECT to_regclass('late_write')::text AS found"))?.found, null);
        return own;
      }));
      assert.notEqual(await next(), pid);
    });

    await context.test("a lock wait is limited inside the transaction, not when connecting", async () => {
      const key = `reserved-${randomUUID()}`;
      const settings = "SELECT name, setting, reset_val FROM pg_settings WHERE name IN ('lock_timeout', 'idle_in_transaction_session_timeout') ORDER BY name";
      await observer.withAdvisoryLock(key, async () => {
        await assert.rejects(bindReservedConnection(() => db.transaction(async (tx) => {
          assert.deepEqual(await tx.query(settings), [{ name: "idle_in_transaction_session_timeout", setting: "10000", reset_val: "0" }, { name: "lock_timeout", setting: "3000", reset_val: "0" }]);
          await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
        })), code("55P03"));
      });
    });

    await context.test("a lock is freed when the network dies while the work holds it", async () => {
      const key = `reserved-${randomUUID()}`;
      const network = await breakableNetwork();
      const remote = openDatabase(network.url);
      try {
        await assert.rejects(bindReservedConnection(() => remote.transaction(async (tx) => {
          await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
          network.kill();
          await new Promise(() => {});
        }), 500), code("55P03"));
        await observer.transaction(async (tx) => {
          await tx.execute("SET LOCAL lock_timeout = '15s'");
          await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
        });
      } finally {
        network.end();
        await remote.close();
      }
    });

    await context.test("a busy or lost reserved connection reports a connection failure", async () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let entered!: () => void;
      const busy = new Promise<void>((resolve) => { entered = resolve; });
      const first = bindReservedConnection(() => db.transaction(async () => { entered(); await released; }))();
      await busy;
      await assert.rejects(bindReservedConnection(() => db.transaction((tx) => pidOf(tx))), code("08006"));
      release();
      await first;
      await assert.rejects(bindReservedConnection(() => db.transaction(async (tx) => {
        await observer.query("SELECT pg_terminate_backend($1)", [await pidOf(tx)]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await tx.query("SELECT 1");
      })), code("08006"));
      assert.ok(await bindReservedConnection(() => db.transaction((tx) => pidOf(tx)))());
    });
  } finally { await db.close(); await observer.close(); }
});

test("closing during a save never reports a save that was undone", { timeout: 60_000 }, async () => {
  const observer = openTestDatabase();
  try {
    await observer.execute("CREATE TABLE closing_save (id INTEGER, step INTEGER)");
    const schema = (await observer.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
    // Closing while a lock is being given back releases that connection once.
    for (let round = 0; round < 5; round++) {
      const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
      let closing: Promise<void> | undefined;
      const held = db.withAdvisoryLock(`closing-${randomUUID()}`, async () => { setImmediate(() => { closing = db.close(); }); }).then(() => {}, () => {});
      await held;
      await new Promise((resolve) => setImmediate(resolve));
      await closing;
    }
    for (const [id, order] of ["close first", "commit first", "close between two writes", "close while holding a lock"].entries()) {
      const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
      let started!: () => void;
      const running = new Promise<void>((resolve) => { started = resolve; });
      let closing: Promise<void> | undefined;
      const work = () => db.transaction(async (tx) => {
        await tx.execute("INSERT INTO closing_save VALUES ($1, 1)", [id]);
        started();
        if (order === "commit first") return;
        const slow = tx.query("SELECT pg_sleep(0.05)");
        closing = db.close();
        await slow;
        if (order === "close between two writes") await tx.execute("INSERT INTO closing_save VALUES ($1, 2)", [id]);
      });
      const save = (order === "close while holding a lock" ? db.withAdvisoryLock(`closing-${randomUUID()}`, work) : work()).then(() => true, () => false);
      await running;
      if (order === "commit first") closing = Promise.resolve().then(() => db.close());
      const saved = await save;
      await closing;
      const rows = await observer.query("SELECT step FROM closing_save WHERE id = $1", [id]);
      assert.equal(rows.length, saved ? 1 : 0, `${order}: reported ${saved ? "saved" : "failed"}`);
      if (order !== "commit first") assert.equal(saved, false, order);
    }
  } finally {
    await observer.close();
  }
});

test("closing takes no new work while it waits for a slow statement", { timeout: 60_000 }, async () => {
  const observer = openTestDatabase();
  try {
    await observer.execute("CREATE TABLE closing_failure (id INTEGER)");
    const schema = (await observer.queryOne<{ name: string }>("SELECT current_schema() AS name"))!.name;
    const db = openDatabase(testPostgresDatabaseUrl(), { schema, dropSchemaOnClose: false });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const slow = db.transaction(async (tx) => { await tx.query("SELECT 1"); started(); await tx.query("SELECT pg_sleep(1)"); }).catch(() => {});
    await running;
    let closing: Promise<void> | undefined;
    // Interrupted work must not be able to record itself as failed.
    const interrupted = db.withAdvisoryLock(`closing-${randomUUID()}`, async () => { closing = db.close(); await new Promise((resolve) => setTimeout(resolve, 50)); })
      .catch(() => db.execute("INSERT INTO closing_failure VALUES (1)")).then(() => "recorded", () => "refused");
    assert.equal(await interrupted, "refused");
    await Promise.all([closing, slow]);
    assert.equal((await observer.query("SELECT id FROM closing_failure")).length, 0);
  } finally {
    await observer.close();
  }
});

test("a dead network under the reserved connection does not hold up closing", { timeout: 60_000 }, async () => {
  const network = await breakableNetwork();
  const db = openDatabase(network.url);
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  void bindReservedConnection(() => db.transaction(async (tx) => { await tx.query("SELECT 1"); network.kill(); started(); await new Promise(() => {}); }), 30_000)().catch(() => {});
  await running;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<string>((resolve) => { timer = setTimeout(resolve, 15_000, "still closing"); });
  const result = await Promise.race([db.close().then(() => "closed", (error: Error) => error.message), limit]);
  clearTimeout(timer);
  network.end();
  assert.equal(result, "closed");
});

test("a request the closing database never answers fails instead of waiting forever", { timeout: 60_000 }, async (context) => {
  const db = openTestDatabase();
  await db.query("SELECT 1");
  // The worker is ended without ever reading this one request, as when it is sent just as closing finishes.
  let dropped!: () => void;
  const lost = new Promise<void>((resolve) => { dropped = resolve; });
  const post = Worker.prototype.postMessage;
  context.mock.method(Worker.prototype, "postMessage", function (this: Worker, ...args: Parameters<Worker["postMessage"]>) {
    if ((args[0] as { sql?: string }).sql === "SELECT 'never delivered'") return dropped();
    return post.apply(this, args);
  });
  const settles = async (work: Promise<unknown>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<string>((resolve) => { timer = setTimeout(resolve, 5_000, "still waiting"); });
    try { return await Promise.race([work.then((value) => typeof value === "string" ? value : "resolved", (error: Error) => error.message), limit]); }
    finally { clearTimeout(timer); }
  };
  const outcome = db.query("SELECT 'never delivered'").then(() => "resolved", (error: Error) => error.message);
  await lost;
  await db.close();
  const closed = "Postgres database is closed.";
  assert.equal(await settles(outcome), closed, "sent while closing");
  assert.equal(await settles(db.query("SELECT 1")), closed, "query after close");
  assert.equal(await settles(db.transaction(async () => {})), closed, "transaction after close");
  assert.equal(await settles(db.withAdvisoryLock(`closed-${randomUUID()}`, async () => {})), closed, "lock after close");
  assert.equal(await settles(db.close()), "resolved", "closing twice");
});
