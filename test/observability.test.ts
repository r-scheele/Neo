import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { openDatabase, runMigrations, type AppDatabase } from "../src/db";
import { createAppServer } from "../src/dev-server";
import type { RuntimeEnv } from "../src/env";
import { createObservability, type ProviderHealthRecord, type StructuredLogEvent } from "../src/observability";

test("provider health records webhook failures and structured logs", async () => {
  await withObservabilityDb(async (db) => {
    const logs: StructuredLogEvent[] = [];
    const observability = createObservability({
      enabled: true,
      write: (line) => logs.push(JSON.parse(line) as StructuredLogEvent),
    });
    const server = createAppServer({
      db,
      env: {
        ...testEnv,
        MOCK_PAYMENT_PROVIDER: false,
        MOCK_AI_PROVIDER: false,
        PAYSTACK_SECRET_KEY: "sk_test_paystack",
        AI_DRAFT_PROVIDER: "openai",
        OPENAI_API_KEY: "openai-test-key",
      },
      observability,
    });

    try {
      const baseUrl = await listen(server);
      const webhook = await fetch(`${baseUrl}/webhooks/paystack`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-paystack-signature": "bad-signature",
        },
        body: JSON.stringify({ event: "charge.success", data: { reference: "missing" } }),
      });
      const health = await fetch(`${baseUrl}/health/providers`);
      const body = (await health.json()) as {
        configured: { ai: string; payment: string };
        observed: ProviderHealthRecord[];
      };
      const paystack = body.observed.find((record) => record.provider === "paystack");

      assert.equal(webhook.status, 401);
      assert.equal(health.status, 200);
      assert.equal(body.configured.payment, "paystack");
      assert.equal(body.configured.ai, "openai");
      assert.equal(paystack?.lastOk, false);
      assert.equal(paystack?.errorCount, 1);
      assert.match(paystack?.lastError ?? "", /signature/i);
      assert.ok(logs.some((entry) => entry.event === "provider.event" && entry.provider === "paystack" && entry.ok === false));
      assert.ok(logs.some((entry) => entry.event === "http.request" && entry.path === "/webhooks/paystack" && entry.status === 401));

      const readiness = await fetch(`${baseUrl}/ready`);
      assert.equal(readiness.status, 200);
      assert.deepEqual(await readiness.json(), { ok: true });
    } finally {
      await close(server);
    }
  });
});

const testEnv: RuntimeEnv = {
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1:3000",
  DATABASE_URL: "file::memory:",
  RUN_LIVE_INTEGRATION_TESTS: false,
  MOCK_WHATSAPP_PROVIDER: true,
  MOCK_PAYMENT_PROVIDER: true,
  MOCK_LOGISTICS_PROVIDER: true,
  MOCK_AI_PROVIDER: true,
  MOCK_IDENTITY_PROVIDER: true,
  MOCK_UPLOAD_PROVIDER: true,
  AUTH_SESSION_SECRET: "observability-session-secret",
};

async function withObservabilityDb(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "neo-observability-"));
  const db = openDatabase(`file:${join(dir, "test.sqlite")}`, { sqlitePurpose: "isolated-test" });

  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
