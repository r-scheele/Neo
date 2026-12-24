import assert from "node:assert/strict";
import test from "node:test";

import { openDatabase, openTestDatabase, testPostgresDatabaseUrl } from "../src/shared/db";
import { isConnectionLossError, TransactionOutcomeUnknownError } from "../src/shared/postgres-errors";

const databaseUrl = testPostgresDatabaseUrl();

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** Races a promise against a timeout so a lost connection can never hang the test runner. */
async function settle<T>(promise: Promise<T>, ms: number): Promise<{ status: "resolved"; value: T } | { status: "rejected"; error: unknown } | { status: "timeout" }> {
  return Promise.race([
    promise.then((value) => ({ status: "resolved" as const, value }), (error) => ({ status: "rejected" as const, error })),
    delay(ms).then(() => ({ status: "timeout" as const })),
  ]);
}

/** A signal resolved once the transaction has reported its backend pid and reached the kill point. */
function pidSignal(): { promise: Promise<number>; report: (pid: number) => void } {
  let report!: (pid: number) => void;
  const promise = new Promise<number>((resolve) => { report = resolve; });
  return { promise, report };
}

/** Creates the deferred constraint trigger that makes COMMIT block long enough to be killed mid-commit. */
async function installSlowCommitTrigger(db: ReturnType<typeof openTestDatabase>): Promise<void> {
  await db.execute("CREATE TABLE commit_loss (id int PRIMARY KEY)");
  await db.execute("CREATE OR REPLACE FUNCTION slow_commit_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(10); RETURN NULL; END $$");
  await db.execute("CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON commit_loss DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slow_commit_fn()");
}

// The worker runs jobs as a transaction under an advisory lock, so both kill points use that shape.
test("a backend terminated during a query reports that failure, reuses no connection and lets shutdown complete", { timeout: 20_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(databaseUrl);
  try {
    const signal = pidSignal();
    const locked = db.withAdvisoryLock("during-query", () => db.transaction(async (tx) => {
      signal.report(Number((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid));
      await tx.query("SELECT pg_sleep(10)");
    }));
    const pid = await signal.promise;
    await delay(300);
    assert.equal((await observer.queryOne<{ terminated: boolean }>("SELECT pg_terminate_backend($1) AS terminated", [pid]))?.terminated, true);

    const result = await settle(locked, 5_000);
    assert.equal(result.status, "rejected", "the transaction must fail, not hang or resolve");
    assert.equal((result.error as { code?: string }).code, "57P01", "the query's failure, not the unlock's, is reported");

    const after = await settle(db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"), 2_000);
    assert.equal(after.status, "resolved");
    assert.notEqual(after.value!.pid, pid);
    assert.equal((await settle(db.close(), 5_000)).status, "resolved", "close() must complete after a lost connection");
  } finally {
    await settle(db.close(), 5_000);
    await observer.close();
  }
});

test("a backend terminated between queries fails an open transaction, but not one that already committed", { timeout: 20_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(databaseUrl);
  const kill = async (pid: number) => {
    assert.equal((await observer.queryOne<{ terminated: boolean }>("SELECT pg_terminate_backend($1, 5000) AS terminated", [pid]))?.terminated, true);
  };
  const backend = async (database: typeof db) => Number((await database.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
  try {
    await db.execute("CREATE TABLE between_queries (id int)");
    let lost = 0;
    const open = await settle(db.withAdvisoryLock("between-queries", () => db.transaction(async (tx) => {
      lost = await backend(tx);
      await kill(lost);
      await tx.execute("INSERT INTO between_queries VALUES (1)");
    })), 5_000);
    assert.equal(open.status, "rejected", "the transaction must fail, not hang or resolve");
    assert.ok(isConnectionLossError(open.error), `expected a connection-loss error, got ${String(open.error)}`);

    // Killed after COMMIT, before the unlock: the work is durable and must be reported as such.
    const committed = await settle(db.withAdvisoryLock("between-queries", async () => {
      await db.transaction(async (tx) => { await tx.execute("INSERT INTO between_queries VALUES (2)"); });
      lost = await backend(db);
      await kill(lost);
      return "committed";
    }), 5_000);
    assert.deepEqual(committed, { status: "resolved", value: "committed" });
    assert.notEqual(await backend(db), lost);
    assert.deepEqual(await db.query("SELECT id FROM between_queries"), [{ id: 2 }]);
  } finally {
    await settle(db.close(), 5_000);
    await observer.close();
  }
});

test("a backend terminated during commit reports an unknown outcome and reuses no connection", { timeout: 20_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(databaseUrl);
  try {
    await installSlowCommitTrigger(db);
    const signal = pidSignal();
    const transaction = db.transaction(async (tx) => {
      const pid = Number((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
      await tx.execute("INSERT INTO commit_loss VALUES (1)");
      signal.report(pid);
      return "unreachable";
    });
    const pid = await signal.promise;
    await delay(500); // let COMMIT reach the deferred trigger and start sleeping
    assert.equal((await observer.queryOne<{ terminated: boolean }>("SELECT pg_terminate_backend($1) AS terminated", [pid]))?.terminated, true);

    const result = await settle(transaction, 8_000);
    assert.equal(result.status, "rejected", "the transaction must fail, not hang or resolve");
    assert.ok(result.error instanceof TransactionOutcomeUnknownError, `expected an unknown-outcome error, got ${String(result.error)}`);

    const after = await settle(db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"), 2_000);
    assert.equal(after.status, "resolved");
    assert.notEqual(after.value!.pid, pid);
  } finally {
    await settle(db.close(), 5_000);
    await observer.close();
  }
});
