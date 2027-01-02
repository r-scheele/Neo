import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { openDatabase, openTestDatabase, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";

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

const answers = async (work: Promise<unknown>) => {
  let timer!: ReturnType<typeof setTimeout>;
  const late = new Promise<string>((resolve) => { timer = setTimeout(() => resolve("does not answer"), 3_000); });
  try { return await Promise.race([work.then(() => "answers"), late]); }
  finally { clearTimeout(timer); }
};

/** Holds `count` locks, as saves do while file storage is silent. */
async function holdLocks(db: AppDatabase, count: number) {
  let release!: () => void;
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  const pids: number[] = [];
  const work = Array.from({ length: count }, (_, index) => db.withAdvisoryLock(`held-${index}`, async () => {
    pids.push(Number((await db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid));
    await proceed;
    // Everything a holder does next runs on the connection it already has.
    await db.query("SELECT 1");
    await db.transaction((tx) => tx.withAdvisoryLock(`held-${index}:transaction`, () => tx.query("SELECT 1")));
    await db.withAdvisoryLock(`held-${index}:nested`, () => db.query("SELECT 1"));
    await Promise.all([db.query("SELECT 1"), db.query("SELECT 1")]);
  }));
  const settled = Promise.allSettled(work);
  while (pids.length < Math.min(count, 10)) await new Promise((resolve) => setTimeout(resolve, 5));
  return { pids, release, settled };
}

test("ten waiting lock holders leave queries, transactions and locks inside a transaction working", { timeout: 30_000 }, async () => {
  const db = openTestDatabase();
  const held = await holdLocks(db, 10);
  let eleventh = "waits";
  const last = db.withAdvisoryLock("held-10", () => { eleventh = "entered"; });
  try {
    assert.equal(await answers(db.query("SELECT 1")), "answers");
    assert.equal(await answers(db.transaction(async (tx) => {
      await tx.withAdvisoryLock("free-key", () => tx.query("SELECT 1"));
      assert.equal(await tx.tryWithAdvisoryLock!("held-0", () => "entered"), undefined, "the key itself stays locked");
    })), "answers");
    assert.equal(eleventh, "waits", "only ten locks are held at once");
    held.release();
    assert.deepEqual((await held.settled).map((result) => result.status), Array(10).fill("fulfilled"));
    await last;
    assert.equal(eleventh, "entered");
  } finally { held.release(); await held.settled; await last; await db.close(); }
});

test("a lock holder that loses its connection fails alone and its lock is free again", { timeout: 30_000 }, async () => {
  const db = openTestDatabase();
  const held = await holdLocks(db, 3);
  try {
    await db.query("SELECT pg_terminate_backend($1)", [held.pids[0]]);
    held.release();
    assert.deepEqual((await held.settled).map((result) => result.status).sort(), ["fulfilled", "fulfilled", "rejected"]);
    assert.equal(await answers(Promise.all(Array.from({ length: 12 }, (_, index) => db.withAdvisoryLock(`held-${index}`, () => db.query("SELECT 1"))))), "answers");
  } finally { held.release(); await held.settled; await db.close(); }
});

test("close ends the connections of locks that are still held", { timeout: 30_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(testPostgresDatabaseUrl());
  try {
    const held = await holdLocks(db, 3);
    assert.equal(await answers(db.close()), "answers");
    const left = await observer.query("SELECT pid FROM pg_stat_activity WHERE pid = ANY($1::int[])", [held.pids]);
    assert.equal(left.length, 0);
  } finally { await observer.close(); }
});
