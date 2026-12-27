import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { openDatabase, openTestDatabase, testPostgresDatabaseUrl } from "../src/shared/db";

test("advisory holders can query and transact with a saturated pool, preserving nested locks and rollback", { timeout: 15_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(testPostgresDatabaseUrl());
  const key = `pool-lock-${randomUUID()}`;
  let release!: () => void;
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { entered = resolve; });
  try {
    await db.execute("CREATE TABLE lock_counter (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)");
    await db.execute("INSERT INTO lock_counter VALUES (1,0)");
    const increment = async () => {
      const value = await db.queryOne<{ value: number }>("SELECT value FROM lock_counter WHERE id=1");
      await db.execute("UPDATE lock_counter SET value=$1 WHERE id=1", [Number(value!.value) + 1]);
    };
    const first = db.withAdvisoryLock(key, async () => {
      entered();
      await proceed;
      const before = await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await db.transaction(async (tx) => {
        assert.equal((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))?.pid, before?.pid);
        await increment();
        await tx.withAdvisoryLock(`${key}:nested`, () => tx.query("SELECT 1"));
      });
      assert.equal((await observer.queryOne<{ available: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS available", [key]))?.available, false, "nested unlock must preserve the outer lock");
      await assert.rejects(() => db.transaction(async (tx) => { await tx.execute("UPDATE lock_counter SET value=99"); throw new Error("rollback proof"); }), /rollback proof/);
      await Promise.all([db.transaction(increment), db.transaction(increment)]);
    });
    await held;
    const waiters = Array.from({ length: 10 }, () => db.withAdvisoryLock(key, increment));
    const deadline = Date.now() + 3000;
    let waiting = 0;
    while (waiting < 9 && Date.now() < deadline) {
      waiting = Number((await observer.queryOne<{ count: number }>("SELECT count(*) AS count FROM pg_locks WHERE locktype='advisory' AND objid=(hashtext($1)::bigint & 4294967295)::oid AND NOT granted", [key]))?.count);
      if (waiting < 9) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(waiting, 9, "the holder and nine waiting locks must fill the default ten-client pool");
    release();
    await Promise.all([first, ...waiters]);
    assert.equal(Number((await db.queryOne<{ value: number }>("SELECT value FROM lock_counter WHERE id=1"))?.value), 13);
    await assert.rejects(() => db.transaction(async (tx) => {
      await tx.withAdvisoryLock(key, () => tx.query("SELECT * FROM nonexistent_lock_test_table"));
    }), /nonexistent_lock_test_table/);
    await db.withAdvisoryLock(key, async () => {
      let began!: () => void;
      const started = new Promise<void>((resolve) => { began = resolve; });
      let fail!: () => void;
      const failure = new Promise<void>((resolve) => { fail = resolve; });
      const rollback = db.transaction(async (tx) => {
        await tx.execute("INSERT INTO lock_counter VALUES (2,1)");
        began();
        await failure;
        throw new Error("sibling transaction rollback");
      });
      await started;
      const sibling = db.execute("INSERT INTO lock_counter VALUES (3,1)");
      fail();
      await assert.rejects(() => rollback, /sibling transaction rollback/);
      await sibling;
      assert.equal((await db.queryOne("SELECT id FROM lock_counter WHERE id=2")), undefined);
      assert.equal((await db.queryOne<{ id: number }>("SELECT id FROM lock_counter WHERE id=3"))?.id, 3, "successful sibling write must not join another callback's rollback");
    });
    const available = await observer.queryOne<{ available: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS available", [key]);
    assert.equal(available?.available, true);
    await observer.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
  } finally { release?.(); await db.close(); await observer.close(); }
});

test("the next caller never gets a connection that PostgreSQL ended", { timeout: 60_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(testPostgresDatabaseUrl());
  const endConnection = async () => {
    const { pid } = (await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!;
    assert.equal((await observer.queryOne<{ ended: boolean }>("SELECT pg_terminate_backend($1) AS ended", [pid]))?.ended, true);
  };
  try {
    // The error can arrive before the connection closes. That is a matter of timing, so each case runs many times.
    for (let round = 0; round < 60; round++) {
      await assert.rejects(db.transaction(endConnection));
      assert.equal((await db.queryOne<{ one: number }>("SELECT 1 AS one"))?.one, 1, `after a failed commit, round ${round}`);
      await assert.rejects(db.withAdvisoryLock("ended-connection", endConnection));
      assert.equal((await db.queryOne<{ one: number }>("SELECT 1 AS one"))?.one, 1, `after a failed unlock, round ${round}`);
    }
  } finally { await db.close(); await observer.close(); }
});
