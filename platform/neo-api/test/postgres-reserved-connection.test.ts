import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { bindReservedConnection, openDatabase, openTestDatabase, testPostgresDatabaseUrl } from "../src/shared/db";

const code = (expected: string) => (error: Error & { code?: string }) => error.code === expected;
const pidOf = async (db: { queryOne: ReturnType<typeof openTestDatabase>["queryOne"] }) => (await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid;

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
      const settings = "SELECT setting, reset_val FROM pg_settings WHERE name = 'lock_timeout'";
      await observer.withAdvisoryLock(key, async () => {
        await assert.rejects(bindReservedConnection(() => db.transaction(async (tx) => {
          assert.deepEqual(await tx.queryOne(settings), { setting: "3000", reset_val: "0" });
          await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
        })), code("55P03"));
      });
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
