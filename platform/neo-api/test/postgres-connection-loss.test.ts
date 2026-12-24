import assert from "node:assert/strict";
import test from "node:test";

import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl } from "../src/shared/db";
import { claimNextOutboxCommand, enqueueOutboxCommand, failOutboxCommand } from "../src/shared/durable-queue";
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

test("a backend terminated during a query fails the transaction promptly and reuses no connection", { timeout: 20_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(databaseUrl);
  try {
    await db.execute("CREATE TABLE during_query (id int)");
    const signal = pidSignal();
    const transaction = db.transaction(async (tx) => {
      const pid = Number((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
      signal.report(pid);
      await tx.query("SELECT pg_sleep(10)");
      return "unreachable";
    });
    const pid = await signal.promise;
    await delay(300);
    assert.equal((await observer.queryOne<{ terminated: boolean }>("SELECT pg_terminate_backend($1) AS terminated", [pid]))?.terminated, true);

    const result = await settle(transaction, 5_000);
    assert.equal(result.status, "rejected", "the transaction must fail, not hang or resolve");
    assert.ok(isConnectionLossError(result.error), `expected a connection-loss error, got ${String(result.error)}`);

    // The pool still works and never hands out the terminated backend.
    const after = await settle(db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"), 2_000);
    assert.equal(after.status, "resolved");
    assert.notEqual(after.value!.pid, pid);
  } finally {
    await settle(db.close(), 5_000);
    await observer.close();
  }
});

test("a backend terminated between two queries fails the transaction promptly and reuses no connection", { timeout: 20_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(databaseUrl);
  try {
    await db.execute("CREATE TABLE between_queries (id int)");
    const signal = pidSignal();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const transaction = db.transaction(async (tx) => {
      const pid = Number((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
      signal.report(pid);
      await gate;
      await tx.query("SELECT 1");
      await tx.execute("INSERT INTO between_queries VALUES (1)");
      return "unreachable";
    });
    const pid = await signal.promise;
    assert.equal((await observer.queryOne<{ terminated: boolean }>("SELECT pg_terminate_backend($1) AS terminated", [pid]))?.terminated, true);
    release();

    const result = await settle(transaction, 5_000);
    assert.equal(result.status, "rejected", "the transaction must fail, not hang or resolve");
    assert.ok(isConnectionLossError(result.error), `expected a connection-loss error, got ${String(result.error)}`);

    const after = await settle(db.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"), 2_000);
    assert.equal(after.status, "resolved");
    assert.notEqual(after.value!.pid, pid);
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

test("worker shutdown completes after a lost connection", { timeout: 20_000 }, async () => {
  const db = openTestDatabase();
  const observer = openDatabase(databaseUrl);
  try {
    await db.execute("CREATE TABLE shutdown (id int)");
    const signal = pidSignal();
    const transaction = db.transaction(async (tx) => {
      const pid = Number((await tx.queryOne<{ pid: number }>("SELECT pg_backend_pid() AS pid"))!.pid);
      signal.report(pid);
      await tx.query("SELECT pg_sleep(10)");
    });
    const pid = await signal.promise;
    await delay(300);
    await observer.queryOne("SELECT pg_terminate_backend($1)", [pid]);
    await settle(transaction, 5_000);

    const closed = await settle(db.close(), 5_000);
    assert.equal(closed.status, "resolved", "close() must complete after a lost connection");
  } finally {
    await observer.close();
  }
});

test("an unknown commit outcome reconciles an outbox command instead of failing or retrying it", { timeout: 20_000 }, async () => {
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    const enqueued = await enqueueOutboxCommand(db, {
      domain: "commerce", commandType: "whatsapp_send", aggregateType: "order", aggregateId: "order-1",
      idempotencyKey: "commit-loss-once", orderingSequence: 0, provider: "meta",
      payload: { to: "+2348000000001", text: "hello" },
    });
    assert.equal(enqueued.duplicate, false);
    const claimed = await claimNextOutboxCommand(db, "worker-1");
    assert.ok(claimed, "the enqueued command must be claimable");
    assert.equal(claimed.status, "processing");

    const failed = await failOutboxCommand(db, claimed, new TransactionOutcomeUnknownError());
    assert.equal(failed.status, "reconciling", "an unknown commit outcome must reconcile, not fail or retry");
    assert.equal(failed.reconciliationStatus, "pending");
  } finally {
    await db.close();
  }
});
