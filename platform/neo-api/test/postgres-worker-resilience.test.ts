import assert from "node:assert/strict";
import test from "node:test";
import net from "node:net";
import { randomUUID } from "node:crypto";

import { openDatabase, openTestDatabase, testPostgresDatabaseUrl } from "../src/shared/db";
import { isConnectionLossError } from "../src/shared/postgres-errors";

const databaseUrl = testPostgresDatabaseUrl();

function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** Races a promise against a timeout so a hang can never stall the test runner. */
async function settle<T>(promise: Promise<T>, ms: number): Promise<{ status: "resolved"; value: T } | { status: "rejected"; error: unknown } | { status: "timeout" }> {
  return Promise.race([
    promise.then((value) => ({ status: "resolved" as const, value }), (error) => ({ status: "rejected" as const, error })),
    delay(ms).then(() => ({ status: "timeout" as const })),
  ]);
}

/** Sets short-lived Postgres timeouts so hang scenarios fail fast, restoring the prior values after. */
function withPostgresTimeouts<T>(timeouts: Record<string, string>, action: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(timeouts)) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  return action().finally(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function connectionLossError(message = "terminating connection due to administrator command", code = "57P01"): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

/** A TCP proxy in front of Postgres whose forwarding can be frozen to simulate a silent connection. */
function silentProxy(targetUrl: string) {
  const target = new URL(targetUrl);
  let frozen = false;
  const proxy = net.createServer((client) => {
    const server = net.connect(Number(target.port), target.hostname);
    client.on("data", (chunk) => { if (!frozen) server.write(chunk); });
    server.on("data", (chunk) => { if (!frozen) client.write(chunk); });
    client.on("error", () => {});
    server.on("error", () => {});
    client.on("close", () => server.destroy());
    server.on("close", () => { if (!frozen) client.destroy(); });
  });
  return {
    listen: () => new Promise<number>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve((proxy.address() as net.AddressInfo).port))),
    freeze: () => { frozen = true; },
    thaw: () => { frozen = false; },
    close: () => new Promise<void>((resolve) => proxy.close(() => resolve())),
  };
}

test("a silently stalled connection fails queries and close with bounded timeouts", async () => {
  await withPostgresTimeouts({
    POSTGRES_QUERY_TIMEOUT_MS: "1200",
    POSTGRES_SHUTDOWN_TIMEOUT_MS: "1500",
    POSTGRES_CONNECT_TIMEOUT_MS: "1500",
  }, async () => {
    const proxy = silentProxy(databaseUrl);
    const proxyPort = await proxy.listen();
    const proxied = databaseUrl.replace(new URL(databaseUrl).host, `127.0.0.1:${proxyPort}`);
    const db = openDatabase(proxied);
    const table = `stalled_${randomUUID().replaceAll("-", "")}`;
    try {
      await db.execute(`CREATE TABLE ${table} (id int)`);
      const transaction = db.transaction(async (tx) => {
        await tx.query("SELECT 1");
        proxy.freeze();
        await tx.query("SELECT 2");
      });
      const result = await settle(transaction, 5_000);
      assert.equal(result.status, "rejected", "a stalled query must fail, not hang");
      proxy.thaw();
      const closed = await settle(db.close(), 5_000);
      assert.equal(closed.status, "resolved", "close() must complete after a stalled connection");
    } finally {
      proxy.thaw();
      await settle(db.close(), 5_000);
      await proxy.close();
    }
  });
});

test("an exhausted pool fails new work with a bounded timeout instead of hanging", async () => {
  await withPostgresTimeouts({ POSTGRES_CONNECT_TIMEOUT_MS: "800", POSTGRES_QUERY_TIMEOUT_MS: "1500" }, async () => {
    const db = openTestDatabase();
    const observer = openDatabase(databaseUrl);
    try {
      await db.execute("CREATE TABLE exhausted (id int)");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const transactions = Array.from({ length: 10 }, () => db.transaction(async (tx) => { await tx.query("SELECT 1"); await gate; }));
      await delay(400);
      const result = await settle(db.query("SELECT 1"), 5_000);
      assert.equal(result.status, "rejected", "a query against an exhausted pool must fail with a bounded timeout, not hang");
      release();
      await Promise.all(transactions);
      const after = await settle(db.queryOne<{ ok: number }>("SELECT 1 AS ok"), 5_000);
      assert.equal(after.status, "resolved", "the pool must recover once clients are released");
      assert.equal(after.value!.ok, 1);
    } finally {
      await settle(db.close(), 5_000);
      await observer.close();
    }
  });
});

test("close with an open transaction completes and later calls reject instead of hanging", async () => {
  await withPostgresTimeouts({ POSTGRES_SHUTDOWN_TIMEOUT_MS: "1500", POSTGRES_QUERY_TIMEOUT_MS: "1200" }, async () => {
    const db = openTestDatabase();
    const observer = openDatabase(databaseUrl);
    try {
      await db.execute("CREATE TABLE closing (id int)");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const transaction = db.transaction(async (tx) => { await tx.query("SELECT 1"); await gate; });
      await delay(300);
      const closed = await settle(db.close(), 5_000);
      assert.equal(closed.status, "resolved", "close() must complete even with an open transaction");
      release();
      await settle(transaction, 5_000);
      const after = await settle(db.query("SELECT 1"), 5_000);
      assert.equal(after.status, "rejected", "calls after close() must reject, not hang");
    } finally {
      await observer.close();
    }
  });
});

test("isConnectionLossError does not treat ordinary SQL errors mentioning socket or network as connection loss", () => {
  assert.equal(isConnectionLossError(new Error('insert violates constraint "network_fk"')), false);
  assert.equal(isConnectionLossError(new Error('column "socket_id" does not exist')), false);
  assert.equal(isConnectionLossError(connectionLossError()), true);
  assert.equal(isConnectionLossError(new Error("Client has encountered a connection error and is not queryable")), true);
});
