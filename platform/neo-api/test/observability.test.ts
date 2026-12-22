import { mkdtempSync, rmSync } from "node:fs";
import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  generateKeyPairSync,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createHomesMobileSession, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";
import { createUser } from "../src/commerce/commerce";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { claimNextOutboxCommand, enqueueOutboxCommand, receiveInboxEvent, runDurableWorkerOnce, TransientProviderError } from "../src/shared/durable-queue";
import { queueOperationsHealth } from "../src/shared/queue-observability";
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
      assert.equal(paystack?.lastError, "unauthorized");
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

  assert.equal(logs[0]?.error, "rejected");
  assert.equal(logs[1]?.error, undefined);
  assert.equal(observability.providerHealth()[0]?.lastError, "rejected");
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

      const firstRequest = first.headers.get("x-request-id");
      const secondRequest = duplicate.headers.get("x-request-id");
      assert.match(firstRequest!, /^req_/);
      assert.match(secondRequest!, /^req_/);
      assert.notEqual(firstRequest, secondRequest);
      assert.match(persisted!.trace_id, /^trace_/);
      assert.deepEqual(lifecycle.map((event) => event.trace_id), [persisted!.trace_id]);
      assert.deepEqual(logs.filter((event) => event.event === "provider.event").map(({ requestId, traceId }) => [requestId, traceId]),
        [[firstRequest, persisted!.trace_id], [secondRequest, persisted!.trace_id]]);
      assert.equal((await duplicate.json() as { duplicate: boolean }).duplicate, true);
      assert.equal(unsafe.headers.get("x-request-id")?.startsWith("req_"), true);
      assert.ok(logs.some((event) => event.event === "http.request" && event.requestId === firstRequest));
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
        && entry.error === "rejected"));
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

test("a durable execution trace survives a failed provider attempt and a worker restart", async () => {
  const url = testPostgresDatabaseUrl();
  const schema = `neo_test_${randomUUID().replaceAll("-", "")}`;
  const db = openDatabase(url, { schema, dropSchemaOnClose: true });
  const connect = () => openDatabase(url, { schema, dropSchemaOnClose: false });
  const privateMarker = "Synthetic-Private-577-Raw-Name";
  const supplied = `trace_${randomUUID()}`;
  const now = new Date().toISOString();
  const later = new Date(Date.parse(now) + 20_000).toISOString();
  const command = {
    commandType: "whatsapp_send" as const, aggregateType: "synthetic", aggregateId: "synthetic-thread-577",
    idempotencyKey: "synthetic-reply-577", orderingSequence: 0, provider: privateMarker,
    payload: { body: privateMarker, routeId: privateMarker, phone: "+12025550577" }, traceId: supplied,
  };

  try {
    await runMigrations(db);
    const owner = await createUser(db, { name: "Synthetic trace owner", phoneNumber: "+2348000000579", roles: ["merchant_owner"] });
    const outsider = await createUser(db, { name: "Synthetic foreign owner", phoneNumber: "+2348000000580", roles: ["merchant_owner"] });
    const workspace = await createNeoWorkspace(db, { actorUserId: owner.id, name: "Synthetic 577 A", environment: "test" });
    const foreign = await createNeoWorkspace(db, { actorUserId: outsider.id, name: "Synthetic 577 B", environment: "test" });
    const receipt = {
      tenantId: workspace.id, eventType: "whatsapp_message" as const, provider: privateMarker,
      providerEventId: "synthetic-577", conversationKey: "+12025550577", traceId: supplied,
      payload: { ...command.payload, token: "synthetic-token-577" }, now,
    };
    const [first, second] = await Promise.all([receiveInboxEvent(db, receipt), receiveInboxEvent(db, receipt)]);
    const traceId = first.event.traceId;
    assert.notEqual(traceId, supplied);
    assert.equal(second.event.traceId, traceId);
    assert.equal(Number(first.duplicate) + Number(second.duplicate), 1);

    const worker = connect();
    try {
      const firstPass = await runDurableWorkerOnce(worker, {
        inbox: async () => {
          const same = await enqueueOutboxCommand(worker, { ...command, tenantId: workspace.id, now });
          const other = await enqueueOutboxCommand(worker, {
            ...command, idempotencyKey: "synthetic-foreign-577", aggregateId: "synthetic-foreign-577",
            tenantId: foreign.id, notBefore: new Date(Date.parse(now) + 60_000).toISOString(), now,
          });
          assert.equal(same.command.traceId, traceId);
          assert.notEqual(other.command.traceId, traceId);
        },
        outbox: () => {
          const error = new TransientProviderError(privateMarker);
          error.name = privateMarker;
          throw error;
        },
      }, { workerId: "first-synthetic-worker", now });
      assert.equal(firstPass.inbox?.status, "completed");
      assert.equal(firstPass.outbox?.status, "retry");
      assert.equal(firstPass.outbox?.attempts, 1);
    } finally {
      await worker.close();
    }

    const restarted = connect();
    try {
      const settled = await runDurableWorkerOnce(restarted, {
        inbox: () => assert.fail("The original inbox event was handled already."),
        outbox: (claimed) => {
          assert.equal(claimed.traceId, traceId);
          assert.equal(claimed.attempts, 2);
          const throwing = createObservability({ write: () => { throw new Error(privateMarker); } });
          throwing.recordProviderEvent({ provider: "meta", operation: "webhook.receive", ok: true, traceId });
          return { providerReference: privateMarker, response: { raw: privateMarker } };
        },
      }, { workerId: "restarted-synthetic-worker", now: later });
      assert.equal(settled.outbox?.status, "completed");
      assert.equal(settled.outbox?.traceId, traceId);
    } finally {
      await restarted.close();
    }

    const server = createAppServer({ db, env: { ...testEnv, PROCESS_ROLE: "web" } });
    try {
      const origin = await listen(server);
      const cookieFor = async (phoneNumber: string) => {
        const participant = await verifiedHomesParticipant(db, phoneNumber);
        const session = await createHomesMobileSession(db, { participantId: participant.id, canonicalPhone: phoneNumber, platform: "web" });
        return homesMobileSessionCookie(session.token).split(";")[0]!;
      };
      const ownCookie = await cookieFor(owner.phoneNumber);
      const foreignCookie = await cookieFor(outsider.phoneNumber);
      const lookup = (workspaceId: string, cookie: string) =>
        fetch(`${origin}/workspace/operations/trace?workspaceId=${workspaceId}&traceId=${traceId}`, { headers: { cookie } });
      const own = await lookup(workspace.id, ownCookie);
      assert.equal(own.status, 200);
      assert.equal(own.headers.get("cache-control"), "private, no-store");
      const trace = await own.json() as { traceId: string; stages: Array<{ code: string; attempt: number; kind: string; durationMs: number }> };
      assert.equal(trace.traceId, traceId);
      assert.deepEqual(trace.stages.filter(({ kind }) => kind === "outbox_command").map(({ code, attempt }) => [code, attempt]).sort(), [
        ["queue.attempted", 1], ["queue.attempted", 2], ["queue.claimed", 1], ["queue.claimed", 2],
        ["queue.completed", 2], ["queue.queued", 0], ["queue.retry_scheduled", 1],
      ]);
      const blocked = await lookup(workspace.id, foreignCookie);
      const unknown = await lookup(foreign.id, foreignCookie);
      assert.equal(blocked.status, 404);
      assert.equal(unknown.status, 404);
      assert.deepEqual(await blocked.json(), await unknown.json());

      const rows = await db.query("SELECT * FROM platform_lifecycle_events WHERE trace_id = $1", [traceId]);
      assert.equal(rows.length, trace.stages.length);
      const summary = await queueOperationsHealth(db, "test", later);
      assert.deepEqual(summary.providers.map(({ capability, outcome, count }) => [capability, outcome, count]),
        [["messaging", "retryable", 1], ["messaging", "succeeded", 1]]);
      assert.ok(summary.providers.every(({ meanMs }) => Number.isInteger(meanMs) && meanMs >= 0));
      assert.doesNotMatch(JSON.stringify([rows, trace, summary]), /Synthetic-Private|12025550577|synthetic-token-577|synthetic-reply-577/);
    } finally {
      await close(server);
    }
  } finally {
    await db.close();
  }
});

test("split workers write independent checkpoints and only operations can read queue detail", async () => {
  await withObservabilityDb(async (db) => {
    const web = createAppServer({ db, env: { ...testEnv, PROCESS_ROLE: "web" } });
    const first = createAppServer({ db, env: { ...testEnv, PROCESS_ROLE: "worker" } });
    const second = createAppServer({ db, env: { ...testEnv, PROCESS_ROLE: "worker" } });
    let firstClosed = false;
    try {
      const [origin] = await Promise.all([listen(web), listen(first), listen(second)]);
      for (let ticks = 0; ticks < 80; ticks++) {
        if ((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_worker_checkpoints"))?.count === 2) break;
        await delay(50);
      }
      assert.deepEqual(await db.query("SELECT role, COUNT(*) AS count FROM neo_worker_checkpoints GROUP BY role"), [{ role: "worker", count: 2 }]);
      await close(first);
      firstClosed = true;
      await db.execute("UPDATE neo_worker_checkpoints SET checked_at = NOW() - INTERVAL '60 seconds' WHERE instance_id = (SELECT MIN(instance_id::text)::uuid FROM neo_worker_checkpoints)");
      await close(second);
      const past = new Date(Date.now() - 120_000).toISOString();
      const now = new Date().toISOString();
      await enqueueOutboxCommand(db, {
        commandType: "whatsapp_send", aggregateType: "synthetic", aggregateId: "stalled-577", payload: {},
        idempotencyKey: "stalled-577", provider: "mock", orderingSequence: 0, now: past,
      });
      await claimNextOutboxCommand(db, "synthetic-stalled", { now: past, leaseMs: 100 });

      const admin = await createUser(db, { name: "Synthetic ops admin", phoneNumber: "+12025550581", roles: ["ops_admin"] });
      const challenge = await createAdminAuthChallenge(db, admin.phoneNumber);
      const session = await verifyAdminAuthChallenge(db, challenge.token);
      const cookie = adminSessionCookie(session, testEnv.AUTH_SESSION_SECRET!).split(";")[0]!;
      assert.equal((await fetch(`${origin}/admin/operations/queues`)).status, 403);
      assert.deepEqual(await (await fetch(`${origin}/health/queues`)).json(), { ok: true });
      const result = await fetch(`${origin}/admin/operations/queues`, { headers: { cookie } });
      assert.equal(result.status, 200);
      const summary = await result.json() as Awaited<ReturnType<typeof queueOperationsHealth>>;
      assert.deepEqual(summary.workers.map(({ role, ready, stale }) => ({ role, ready, stale })), [{ role: "worker", ready: 1, stale: 1 }]);
      assert.equal(summary.queues.find(({ kind, status }) => kind === "outbox" && status === "processing")?.expiredLeases, 1);
      assert.ok(summary.queues.some(({ oldestAgeMs }) => (oldestAgeMs ?? 0) >= Date.parse(now) - Date.parse(past)));
      assert.doesNotMatch(JSON.stringify(summary), /stalled-577|synthetic-stalled/);
    } finally {
      if (!firstClosed) await close(first);
      if (second.listening) await close(second);
      await close(web);
    }
  });
});

test("logs and provider health use bounded labels and omit planted private values", () => {
  const logs: string[] = [];
  const observability = createObservability({ write: (line) => logs.push(line) });
  for (let i = 0; i < 100; i++) {
    observability.recordProviderEvent({
      provider: `private-provider-${i}`, operation: `private-operation-${i}`, ok: false,
      error: new Error("private-name-577"), traceId: "private-token-577", durationMs: 5,
    });
    observability.recordHttpRequest({
      requestId: "private-header-577", path: "/private-name-577?token=private-token-577",
      method: "GET", status: 500, durationMs: 1,
    });
  }
  assert.deepEqual(observability.providerHealth().map(({ provider, lastOperation, operationCount }) =>
    [provider, lastOperation, operationCount]), [["other", "other", 100]]);
  assert.equal(logs.length, 200);
  assert.doesNotMatch(JSON.stringify([logs, observability.providerHealth()]), /private-/);
});

const testEnv: RuntimeEnv = {
  APP_ENV: "test",
  APP_URL: "http://127.0.0.1:3000",
  DATABASE_URL: process.env.NEO_TEST_POSTGRES_URL,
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
