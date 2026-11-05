import { mkdtempSync, rmSync } from "node:fs";
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  generateKeyPairSync,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { openDatabase, openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { createAppServer } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import { createObservability, type ProviderHealthRecord, type StructuredLogEvent } from "../src/shared/observability";
import { createMockWhatsAppSignature } from "../src/shared/whatsapp-provider";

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
        operationsConvergence: { freshness: string; registeredDetectors: string[] };
        observed: ProviderHealthRecord[];
      };
      const paystack = body.observed.find((record) => record.provider === "paystack");

      assert.equal(webhook.status, 401);
      assert.equal(health.status, 200);
      assert.equal(body.configured.payment, "paystack");
      assert.equal(body.configured.ai, "openai");
      assert.equal(body.operationsConvergence.freshness, "never_run");
      assert.equal(body.operationsConvergence.registeredDetectors.includes("catalogue_convergence"), true);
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

test("successful provider logs do not repeat an earlier error", () => {
  const logs: StructuredLogEvent[] = [];
  const observability = createObservability({
    enabled: true,
    write: (line) => logs.push(JSON.parse(line) as StructuredLogEvent),
  });

  observability.recordProviderEvent({
    ok: false,
    operation: "flow.client_error",
    provider: "meta",
    status: 200,
    error: "payload-schema-error",
  });
  observability.recordProviderEvent({
    ok: true,
    operation: "flow.endpoint",
    provider: "meta",
    status: 200,
  });

  assert.equal(logs[0]?.error, "payload-schema-error");
  assert.equal(logs[1]?.error, undefined);
  assert.equal(observability.providerHealth()[0]?.lastError, "payload-schema-error");
});

test("HTTP request correlation is safe in logs and persists through a duplicate WhatsApp receipt", async () => {
  await withObservabilityDb(async (db) => {
    const logs: StructuredLogEvent[] = [];
    const observability = createObservability({ enabled: true, write: (line) => logs.push(JSON.parse(line) as StructuredLogEvent) });
    const server = createAppServer({ db, env: testEnv, observability });
    const rawBody = JSON.stringify({
      eventId: "correlation-inbound-1",
      providerMessageId: "wamid.correlation-inbound-1",
      fromPhoneNumber: "+2348090000199",
      messageType: "text",
      body: "hello",
    });

    try {
      const baseUrl = await listen(server);
      const first = await fetch(`${baseUrl}/webhooks/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-neo-whatsapp-signature": createMockWhatsAppSignature(rawBody),
          "x-request-id": "audit_request_20260809",
        },
        body: rawBody,
      });
      const firstPayload = await first.json() as { inboxEventId: string };
      const persisted = await db.queryOne<{ trace_id: string }>("SELECT trace_id FROM inbox_events WHERE id = $1", [firstPayload.inboxEventId]);
      const lifecycle = await db.query<{ trace_id: string }>("SELECT trace_id FROM platform_lifecycle_events WHERE source_id = $1", [firstPayload.inboxEventId]);

      const duplicate = await fetch(`${baseUrl}/webhooks/whatsapp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-neo-whatsapp-signature": createMockWhatsAppSignature(rawBody),
          "x-request-id": "second_request_20260809",
        },
        body: rawBody,
      });
      const unsafe = await fetch(`${baseUrl}/ready`, { headers: { "x-request-id": "buyer phone +2348090000199" } });

      assert.equal(first.headers.get("x-request-id"), "audit_request_20260809");
      assert.equal(persisted?.trace_id, "audit_request_20260809");
      assert.equal(lifecycle.every((event) => event.trace_id === "audit_request_20260809"), true);
      assert.equal((await duplicate.json() as { duplicate: boolean }).duplicate, true);
      assert.equal(unsafe.headers.get("x-request-id")?.startsWith("req_"), true);
      assert.ok(logs.some((event) => event.event === "http.request" && event.requestId === "audit_request_20260809"));
      assert.ok(logs.some((event) => event.event === "http.request" && event.requestId === unsafe.headers.get("x-request-id")));
      assert.equal(JSON.stringify(logs).includes("buyer phone +2348090000199"), false);
    } finally {
      await close(server);
    }
  });
});

test("Flow endpoint acknowledges and records Meta client-error notifications that omit request routing fields", async () => {
  await withObservabilityDb(async (db) => {
    const logs: StructuredLogEvent[] = [];
    const observability = createObservability({
      enabled: true,
      write: (line) => logs.push(JSON.parse(line) as StructuredLogEvent),
    });
    const appSecret = "meta-flow-client-error-secret";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const aesKey = randomBytes(16);
    const initialVector = randomBytes(12);
    const clientError = {
      action: "INIT",
      data: {
        error: { code: "payload-schema-error" },
        error_message: "ADDRESS response did not match the published screen schema.",
      },
    };
    const cipher = createCipheriv("aes-128-gcm", aesKey, initialVector);
    const encryptedFlowData = Buffer.concat([
      cipher.update(JSON.stringify(clientError), "utf8"),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const rawBody = JSON.stringify({
      encrypted_aes_key: publicEncrypt({
        key: publicKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      }, aesKey).toString("base64"),
      encrypted_flow_data: encryptedFlowData.toString("base64"),
      initial_vector: initialVector.toString("base64"),
    });
    const server = createAppServer({
      db,
      env: {
        ...testEnv,
        META_APP_SECRET: appSecret,
        META_WHATSAPP_FLOW_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      },
      observability,
    });

    try {
      const baseUrl = await listen(server);
      const response = await fetch(`${baseUrl}/webhooks/whatsapp/flows`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`,
        },
        body: rawBody,
      });
      const encryptedResponse = Buffer.from(await response.text(), "base64");
      const responseVector = Buffer.from(initialVector.map((byte) => byte ^ 0xff));
      const decipher = createDecipheriv("aes-128-gcm", aesKey, responseVector);
      decipher.setAuthTag(encryptedResponse.subarray(encryptedResponse.length - 16));
      const responseBody = Buffer.concat([
        decipher.update(encryptedResponse.subarray(0, -16)),
        decipher.final(),
      ]).toString("utf8");

      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(responseBody), { data: { acknowledged: true } });
      assert.ok(logs.some((entry) =>
        entry.event === "provider.event"
        && entry.operation === "flow.client_error"
        && entry.error === "payload-schema-error: ADDRESS response did not match the published screen schema."));
      assert.ok(logs.some((entry) =>
        entry.event === "provider.event"
        && entry.operation === "flow.endpoint"
        && entry.ok === true
        && entry.error === undefined));
    } finally {
      await close(server);
    }
  });
});

const testEnv: RuntimeEnv = {
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1:3000",
  DATABASE_URL: "postgresql://neo:neo@127.0.0.1:5432/neo_test",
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
  const db = openTestDatabase();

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
