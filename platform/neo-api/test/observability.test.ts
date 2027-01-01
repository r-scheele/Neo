import "./support/block-network";
import { observeLogisticsProvider, observePaymentProvider, observePayoutProvider, observeWhatsAppProvider } from "../src/shared/provider-operations";
import { createPaystackPaymentProvider } from "../src/shared/payments";
import { createSendboxLogisticsProviderFromEnv } from "../src/shared/shipments";
import { createPaystackPayoutProvider } from "../src/shared/payout-provider";
import { createPlatformLifecycleRecorder } from "../src/shared/platform/domain-observability";
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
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
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { openDatabase, openTestDatabase, runMigrations, testPostgresDatabaseUrl, type AppDatabase } from "../src/shared/db";
import { adminSessionCookie, createAdminAuthChallenge, verifyAdminAuthChallenge } from "../src/commerce/admin-auth";
import { createHomesMobileSession, homesMobileSessionCookie } from "../src/homes/homes-mobile-auth";
import { verifiedHomesParticipant } from "./canonical-participant-fixture";
import { createUser } from "../src/commerce/commerce";
import { createNeoWorkspace } from "../src/neo-core/workspaces";
import { claimNextOutboxCommand, enqueueOutboxCommand, receiveInboxEvent, runDurableWorkerOnce, TransientProviderError } from "../src/shared/durable-queue";
import { createQueueTelemetryWriter, queueOperationsHealth, readQueueTrace } from "../src/shared/queue-observability";
import { createAppServer } from "../src/entry/dev-server";
import type { RuntimeEnv } from "../src/shared/env";
import { createObservability, measureProviderCall, withProviderObserver, type ProviderAttempt, type ProviderHealthRecord, type StructuredLogEvent } from "../src/shared/observability";
import { createMetaWhatsAppProvider, createMockWhatsAppSignature, mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { deliverWhatsAppOutboxCommand, type WhatsAppSendCommandPayload } from "../src/shared/provider-runtime";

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
      assert.deepEqual(lifecycle, []);
      assert.equal(first.headers.get("x-neo-execution-trace"), persisted!.trace_id);
      assert.equal(duplicate.headers.get("x-neo-execution-trace"), persisted!.trace_id);
      assert.deepEqual(logs.filter((event) => event.event === "provider.event").map(({ requestId }) => requestId),
        [firstRequest, secondRequest]);
      assert.equal(JSON.stringify(logs).includes(persisted!.trace_id), false);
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
          throwing.recordProviderEvent({ provider: "meta", operation: "webhook.receive", ok: true });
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
      const trace = await own.json() as { traceId: string; stages: Array<{ status: string; attempts: number; kind: string }> };
      assert.equal(trace.traceId, traceId);
      assert.deepEqual(trace.stages.map(({ kind, status, attempts }) => [kind, status, attempts]), [
        ["inbox_event", "completed", 1], ["outbox_command", "completed", 2],
      ]);
      const blocked = await lookup(workspace.id, foreignCookie);
      const unknown = await lookup(foreign.id, foreignCookie);
      assert.equal(blocked.status, 404);
      assert.equal(unknown.status, 404);
      assert.deepEqual(await blocked.json(), await unknown.json());

      const rows = await db.query("SELECT * FROM platform_lifecycle_events WHERE trace_id = $1", [traceId]);
      assert.deepEqual(rows, []);
      const summary = await queueOperationsHealth(db, "test", later);
      assert.deepEqual(summary.providers, [], "a queue settlement is not a measured provider call");
      assert.doesNotMatch(JSON.stringify([trace, summary]), /Synthetic-Private|12025550577|synthetic-token-577|synthetic-reply-577/);
    } finally {
      await close(server);
    }
  } finally {
    await db.close();
  }
});

test("split workers write independent checkpoints and only operations can read queue detail", async () => {
  await withObservabilityDb(async (db) => {
    await db.execute(`INSERT INTO neo_provider_attempt_minutes VALUES
      (NOW() - INTERVAL '8 days', 'test', 'messaging', 'succeeded', 1, 1)`);
    const web = createAppServer({ db, env: { ...testEnv, PROCESS_ROLE: "web" } });
    const first = createAppServer({ db, env: { ...testEnv, PROCESS_ROLE: "worker" } });
    let secondEnabled = true;
    let secondRunning = false;
    let onSecondIdle: (() => void) | undefined;
    const second = createAppServer({
      db, env: { ...testEnv, PROCESS_ROLE: "worker" }, workerEnabled: () => secondEnabled,
      onWorkerStateChange(running) {
        secondRunning = running;
        if (!running) onSecondIdle?.();
      },
    });
    let firstClosed = false;
    try {
      const [origin] = await Promise.all([listen(web), listen(first), listen(second)]);
      for (let ticks = 0; ticks < 80; ticks++) {
        if ((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM neo_worker_checkpoints"))?.count === 2
          && !await db.queryOne("SELECT 1 FROM neo_provider_attempt_minutes")) break;
        await delay(50);
      }
      assert.deepEqual(await db.query("SELECT role, COUNT(*) AS count FROM neo_worker_checkpoints GROUP BY role"), [{ role: "worker", count: 2 }]);
      assert.deepEqual(await db.query("SELECT 1 FROM neo_provider_attempt_minutes"), []);
      await close(first);
      firstClosed = true;
      assert.deepEqual(await db.query("SELECT COUNT(*) AS stopped FROM neo_worker_checkpoints WHERE stopped_at IS NOT NULL"), [{ stopped: 1 }]);
      // A killed process has the same old checkpoint but no clean shutdown marker.
      await db.execute("UPDATE neo_worker_checkpoints SET stopped_at = NULL, checked_at = NOW() - INTERVAL '60 seconds' WHERE stopped_at IS NOT NULL");
      secondEnabled = false;
      // An in-flight pass can still reclaim the expired lease.
      if (secondRunning) await new Promise<void>((resolve) => { onSecondIdle = resolve; });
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
      assert.ok((summary.oldestOutboxAgeMs ?? 0) >= Date.parse(now) - Date.parse(past));
      assert.equal(summary.sections.providers.status, "out_of_date");
      assert.equal(summary.traceExamples?.find(({ kind }) => kind === "outbox")?.status, "processing");
      const homes = await receiveInboxEvent(db, {
        tenantId: "neo-homes", domain: "homes", provider: "meta", eventType: "whatsapp_message",
        providerEventId: "synthetic-routed-homes-577", conversationKey: "homes-primary:synthetic-577", payload: {},
      });
      const url = `${origin}/admin/operations/queues?tenantId=neo-homes&traceId=${homes.event.traceId}`;
      assert.equal((await fetch(url)).status, 403);
      const routed = await fetch(url, { headers: { cookie } });
      assert.equal(routed.status, 200);
      assert.equal((await routed.json() as { traceId: string }).traceId, homes.event.traceId);
      const pool = db.openTelemetryPool!();
      const lock = await pool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE inbox_events IN ACCESS EXCLUSIVE MODE");
        let unlocking: Promise<unknown> | undefined;
        const unlockLater = setTimeout(() => { unlocking = lock.query("ROLLBACK"); }, 1_800);
        try {
          const partial = await queueOperationsHealth(db, "test", new Date().toISOString());
          assert.equal(partial.sections.queue.status, "unavailable");
          assert.equal(partial.sections.workers.status, "out_of_date");
          assert.ok(partial.sections.providers.asOf);
          const boundedRead = await fetch(url, { headers: { cookie } });
          assert.equal(boundedRead.status, 500);
          assert.deepEqual(await boundedRead.json(), { ok: false, error: "Request failed." });
        } finally {
          clearTimeout(unlockLater);
          await (unlocking ?? lock.query("ROLLBACK"));
        }
      } finally {
        lock.release();
        await pool.end();
      }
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
      error: new Error("private-name-577"), durationMs: 5,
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

test("rejected, locked and slow telemetry cannot delay or undo durable sends", async () => {
  await withObservabilityDb(async (db) => {
    const writer = createQueueTelemetryWriter(db, () => undefined);
    const time = new Date().toISOString();
    let providerCalls = 0;
    await db.execute(`CREATE FUNCTION reject_r2_completion() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.code = 'queue.completed' THEN RAISE EXCEPTION 'synthetic lifecycle insert refused'; END IF;
        RETURN NEW;
      END; $$;
      CREATE TRIGGER reject_r2_completion BEFORE INSERT ON platform_lifecycle_events
      FOR EACH ROW EXECUTE FUNCTION reject_r2_completion()`);
    await db.execute(`CREATE FUNCTION reject_r2_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic telemetry insert refused'; END; $$;
      CREATE TRIGGER reject_r2_attempt BEFORE INSERT ON neo_provider_attempt_minutes
      FOR EACH ROW EXECUTE FUNCTION reject_r2_attempt()`);
    const run = async (suffix: string) => {
      const command = { commandType: "whatsapp_send" as const, aggregateType: "synthetic", aggregateId: suffix,
        payload: {}, idempotencyKey: suffix, orderingSequence: 0, provider: "mock", now: time };
      await enqueueOutboxCommand(db, command);
      const result = await writer.observePass("test", () =>
        runDurableWorkerOnce(db, {
          inbox: () => undefined,
          outbox: async () => {
            const accepted = await measureProviderCall("messaging", async () => {
              providerCalls++;
              return { providerReference: "synthetic-accepted" };
            }, () => "succeeded");
            if (suffix === "healthy-r2") {
              // The call has finished, but its durable settlement has not.
              await delay(300);
              assert.deepEqual(await db.query("SELECT 1 FROM neo_provider_attempt_minutes"), [],
                "provider measurement must wait for durable settlement");
            }
            return accepted;
          },
        }, { now: time }));
      assert.equal(result.outbox?.status, "completed");
      assert.equal(result.outbox?.attempts, 1);
    };
    const waitForDrop = async (count: number) => {
      const deadline = performance.now() + 2_000;
      while (writer.dropped() < count) {
        assert.ok(performance.now() < deadline, "expected the telemetry writer to count a drop");
        await delay(10);
      }
    };
    try {
      await run("rejected-r2");
      await waitForDrop(1);
      await db.execute("DROP TRIGGER reject_r2_attempt ON neo_provider_attempt_minutes");
      const pool = db.openTelemetryPool!();
      const lock = await pool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE neo_provider_attempt_minutes IN ACCESS EXCLUSIVE MODE");
        await run("locked-r2");
        await waitForDrop(2);
        await run("still-locked-r2");
        await waitForDrop(3);
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
        await pool.end();
      }
      await db.execute(`CREATE FUNCTION slow_r2_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_sleep(5); RETURN NEW; END; $$;
        CREATE TRIGGER slow_r2_attempt BEFORE INSERT ON neo_provider_attempt_minutes
        FOR EACH ROW EXECUTE FUNCTION slow_r2_attempt()`);
      await run("slow-r2");
      await waitForDrop(4);
      assert.equal(providerCalls, 4);
      await db.execute("DROP TRIGGER slow_r2_attempt ON neo_provider_attempt_minutes");
      await run("healthy-r2");
      await enqueueOutboxCommand(db, {
        commandType: "whatsapp_send", aggregateType: "synthetic", aggregateId: "suppressed-r2",
        payload: {}, idempotencyKey: "suppressed-r2", orderingSequence: 0, provider: "mock", now: time,
      });
      const skipped = await writer.observePass("test", () => runDurableWorkerOnce(db, {
        inbox: () => undefined, outbox: () => ({ response: { outcome: "suppressed" } }),
      }, { now: time }));
      assert.equal(skipped.outbox?.status, "completed");
      const deadline = performance.now() + 2_000;
      for (;;) {
        const snapshot = await queueOperationsHealth(db, "test", new Date().toISOString());
        if (snapshot.providers.length) {
          assert.deepEqual(snapshot.providers.map(({ outcome, count }) => [outcome, count]), [["succeeded", 1]]);
          break;
        }
        assert.ok(performance.now() < deadline, "expected a measured provider call");
        await delay(10);
      }
      assert.equal(providerCalls, 5);
      const beforeBurst = writer.dropped();
      for (let index = 0; index < 100; index++) writer.readAfterCommit("SELECT 1", []);
      assert.equal(writer.dropped() - beforeBurst, 84, "the waiting writes are capped at 16");
    } finally {
      await writer.close();
    }
  });
});

test("legacy work keeps its stored trace and only claimed same-tenant work can pass it to a child", async () => {
  const db = openTestDatabase();
  const previousMigrations = mkdtempSync(join(tmpdir(), "neo-0577-before-181-"));
  try {
    const migrations = resolve("db/migrations");
    for (const name of readdirSync(migrations).filter((name) => name.endsWith(".sql") && name < "181_")) {
      symlinkSync(join(migrations, name), join(previousMigrations, name));
    }
    await runMigrations(db, previousMigrations);
    const input = { provider: "mock", eventType: "whatsapp_message" as const, conversationKey: "legacy-synthetic",
      providerEventId: "legacy-synthetic", payload: {} };
    const queued = await receiveInboxEvent(db, input);
    const legacy = "whatsapp:previous_release+/=";
    await db.execute("UPDATE inbox_events SET trace_id = $1 WHERE id = $2", [legacy, queued.event.id]);
    const erased = await receiveInboxEvent(db, { ...input, providerEventId: "already-erased-synthetic" });
    await createPlatformLifecycleRecorder(db, {
      traceId: erased.event.traceId, tenantId: erased.event.tenantId, domain: erased.event.domain,
      sourceType: "inbox_event", sourceId: erased.event.id,
    }).record({ eventKey: "old-already-erased-synthetic", stage: "queue", outcome: "started", occurredAt: new Date().toISOString() });
    await db.execute("UPDATE inbox_events SET privacy_erased_at = created_at, status = 'dead_letter' WHERE id = $1", [erased.event.id]);

    await runMigrations(db);
    assert.equal(await readQueueTrace(db, "neo", erased.event.traceId), undefined);
    assert.deepEqual(await db.query("SELECT trace_id FROM inbox_events WHERE id = $1", [erased.event.id]), [{ trace_id: "[erased]" }]);
    assert.deepEqual(await db.query("SELECT id FROM platform_lifecycle_events WHERE source_id = $1", [erased.event.id]), []);
    const command = { provider: "mock", commandType: "whatsapp_send" as const, payload: {}, aggregateId: "upgrade",
      aggregateType: "synthetic", orderingSequence: 0, traceId: queued.event.traceId };
    const one = await enqueueOutboxCommand(db, { ...command, idempotencyKey: "untrusted-one", notBefore: "2099-01-01T00:00:00.000Z" });
    const two = await enqueueOutboxCommand(db, { ...command, idempotencyKey: "untrusted-two", notBefore: "2099-01-01T00:00:00.000Z" });
    assert.notEqual(one.command.traceId, command.traceId);
    assert.notEqual(one.command.traceId, two.command.traceId);
    const result = await runDurableWorkerOnce(db, {
      inbox: async () => {
        const child = await enqueueOutboxCommand(db, { ...command, aggregateId: "legacy-child", idempotencyKey: "legacy-child" });
        assert.equal(child.command.traceId, legacy);
      },
      outbox: () => undefined,
    });
    assert.equal(result.inbox?.traceId, legacy);
    assert.equal(result.outbox?.traceId, legacy);
    assert.deepEqual((await readQueueTrace(db, "neo", legacy))?.stages.map(({ status }) => status), ["completed", "completed"]);
    const blank = await receiveInboxEvent(db, { ...input, providerEventId: "legacy-empty" });
    await db.execute("UPDATE inbox_events SET trace_id = '' WHERE id = $1", [blank.event.id]);
    const fallback = `trace_${blank.event.id}`;
    assert.equal((await readQueueTrace(db, "neo", fallback))?.stages[0]?.status, "pending");
    const settled = await runDurableWorkerOnce(db, { inbox: () => undefined, outbox: () => undefined });
    assert.equal(settled.inbox?.traceId, fallback);
    assert.equal((await readQueueTrace(db, "neo", fallback))?.stages[0]?.status, "completed");
  } finally {
    await db.close();
    rmSync(previousMigrations, { recursive: true, force: true });
  }
});

test("a real inbound reply survives rejected or locked conversation telemetry", async () => {
  await withObservabilityDb(async (db) => {
    await db.execute(`CREATE FUNCTION r3_reject_conversation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.code LIKE 'conversation.%' THEN RAISE EXCEPTION 'synthetic refusal'; END IF; RETURN NEW; END; $$;
      CREATE TRIGGER r3_reject_conversation BEFORE INSERT ON platform_lifecycle_events
      FOR EACH ROW EXECUTE FUNCTION r3_reject_conversation()`);
    const deliveries: string[] = [];
    const logs: StructuredLogEvent[] = [];
    const server = createAppServer({
      db, env: { ...testEnv, WHATSAPP_DELIVERY_MODE: "outbox" },
      observability: createObservability({ write: (line) => logs.push(JSON.parse(line)) }),
      whatsappProvider: { ...mockWhatsAppProvider, sendMessage: async (message) => {
        deliveries.push(message.toPhoneNumber);
        return { providerMessageId: `synthetic-delivery-${deliveries.length}` };
      } },
    });
    const lockPool = db.openTelemetryPool!();
    try {
      const origin = await listen(server);
      const send = async (eventId: string, fromPhoneNumber: string) => {
        const body = JSON.stringify({ eventId, providerMessageId: eventId, fromPhoneNumber, messageType: "text", body: "hello" });
        const response = await fetch(origin + "/webhooks/whatsapp", {
          method: "POST", headers: { "content-type": "application/json", "x-neo-whatsapp-signature": createMockWhatsAppSignature(body) }, body,
        });
        assert.equal(response.status, 200);
        return (await response.json() as { inboxEventId: string }).inboxEventId;
      };
      const waitFor = async (id: string, count: number) => {
        const deadline = performance.now() + 8_000;
        while (deliveries.length < count || (await db.queryOne<{ status: string }>("SELECT status FROM inbox_events WHERE id = $1", [id]))?.status !== "completed") {
          assert.ok(performance.now() < deadline, "expected the original message to complete and reply while telemetry fails");
          await delay(20);
        }
        assert.equal(deliveries.length, count);
      };
      await waitFor(await send("r3-conversation-rejected", "+2348012340571"), 1);
      const deadline = performance.now() + 6_000;
      while (!(await queueOperationsHealth(db, "test", new Date().toISOString())).dropped) {
        assert.ok(performance.now() < deadline, "expected durable drops");
        await delay(25);
      }
      assert.ok(logs.some((event) => event.event === "queue.telemetry_dropped" && event.level === "warn"));
      await db.execute("DROP TRIGGER r3_reject_conversation ON platform_lifecycle_events");
      const locker = await lockPool.connect();
      try {
        await locker.query("BEGIN");
        await locker.query("LOCK platform_lifecycle_events IN ACCESS EXCLUSIVE MODE");
        await waitFor(await send("r3-conversation-locked", "+2348012340572"), 2);
      } finally {
        await locker.query("ROLLBACK");
        locker.release();
      }
    } finally {
      await close(server);
      await lockPool.end();
    }
    const beforeRestart = await queueOperationsHealth(db, "test", new Date().toISOString());
    assert.ok((beforeRestart.dropped ?? 0) > 0);
    assert.equal(beforeRestart.workers[0]?.stopped, 1);
    const replacement = createQueueTelemetryWriter(db, () => undefined);
    try {
      replacement.checkpoint(randomUUID(), "all", new Date().toISOString());
      const deadline = performance.now() + 2_000;
      while ((await queueOperationsHealth(db, "test", new Date().toISOString())).sections.providers.status !== "degraded") {
        assert.ok(performance.now() < deadline, "a new process must still report the prior loss");
        await delay(20);
      }
    } finally {
      await replacement.close();
    }
  });
});

test("legacy erasure orders an in-flight lifecycle insert and keeps only anonymous conversation outcome", async () => {
  await withObservabilityDb(async (db) => {
    const { event } = await receiveInboxEvent(db, {
      provider: "mock", eventType: "whatsapp_message", conversationKey: "synthetic-legacy",
      providerEventId: "synthetic-r3-legacy", payload: {},
    });
    const pool = db.openTelemetryPool!();
    const oldWorker = await pool.connect();
    try {
      await oldWorker.query("BEGIN");
      await oldWorker.query(`INSERT INTO platform_lifecycle_events
        (id,event_key,trace_id,tenant_id,domain,stage,outcome,actor_id,session_id,source_type,source_id,code,occurred_at)
        VALUES ('legacy-r3','legacy-key',$1,'neo','commerce','response','completed','actor','session','inbox_event',$2,'conversation.user_visible',$3)`,
      [event.traceId, event.id, event.createdAt]);
      let finished = false;
      const erase = db.execute("UPDATE inbox_events SET conversation_key = 'deleted:synthetic:1' WHERE id = $1", [event.id])
        .then(() => { finished = true; });
      await delay(30);
      assert.equal(finished, false, "the former writer must order its source-row lock with erasure");
      await oldWorker.query("COMMIT");
      await erase;
      assert.equal(await readQueueTrace(db, "neo", event.traceId), undefined);
      assert.deepEqual(await db.query("SELECT code, outcome, source_id, actor_id FROM platform_lifecycle_events WHERE id = 'legacy-r3'"),
        [{ code: "conversation.user_visible", outcome: "completed", source_id: null, actor_id: null }]);
    } finally {
      await oldWorker.query("ROLLBACK");
      oldWorker.release();
      await pool.end();
    }
  });
});

test("adapter transport reports acceptance, delivered results, and failures without counting preflight refusals", async () => {
  const calls: string[] = [];
  const failureStatuses = new Map<string, number>();
  const fake = createServer((request, response) => {
    const path = request.url!;
    calls.push(path);
    const status = failureStatuses.get(path) ?? 200;
    let payload: unknown;
    if (status !== 200) {
      payload = { error: { message: "synthetic rejection" }, message: "synthetic rejection" };
    } else if (path.endsWith("/messages")) {
      payload = { messages: [{ id: "synthetic-meta" }] };
    } else if (path === "/transaction/initialize") {
      payload = { status: true, data: { reference: "synthetic-payment", authorization_url: "https://example.test/pay" } };
    } else if (path === "/transfer") {
      payload = { status: true, data: { reference: "synthetic-payout", status: "success" } };
    } else {
      payload = { data: { rates: [{ enabled: true, key: "synthetic-rate", currency: "NGN", fee: 34 }] } };
    }
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
  });
  const origin = await listen(fake);
  const meta = observeWhatsAppProvider(createMetaWhatsAppProvider({
    appSecret: "synthetic", accessToken: "synthetic", phoneNumberId: "synthetic", graphApiBaseUrl: origin,
  }));
  const payment = observePaymentProvider(createPaystackPaymentProvider({ secretKey: "synthetic", baseUrl: origin }));
  const logistics = observeLogisticsProvider(createSendboxLogisticsProviderFromEnv({
    ...testEnv, MOCK_LOGISTICS_PROVIDER: false, LOGISTICS_PROVIDER: "sendbox", SENDBOX_API_BASE_URL: origin,
    SENDBOX_API_KEY: "synthetic", SENDBOX_WEBHOOK_SECRET: "synthetic",
  }));
  const payout = observePayoutProvider(createPaystackPayoutProvider({ secretKey: "synthetic", baseUrl: origin }));
  const address = { id: "synthetic", recipientName: "Synthetic Person", phoneNumber: "+2348000000573", line1: "Synthetic", city: "Lagos", state: "Lagos", country: "NG" };
  const attempts: ProviderAttempt[] = [];
  try {
    await withProviderObserver((attempt) => attempts.push(attempt), async () => {
      const message = { toPhoneNumber: address.phoneNumber, messageType: "text" as const, body: "Synthetic" };
      await assert.rejects(meta.sendMessage({ ...message, toPhoneNumber: "invalid" }) as Promise<unknown>);
      assert.deepEqual(calls, []);
      await meta.sendMessage(message);
      const init = () => payment.initiatePayment({ orderId: "synthetic", orderNumber: "synthetic", amount: 10000, currency: "NGN", method: "payment_link" });
      const quote = () => logistics.quoteShipment({ orderId: "synthetic", orderNumber: "synthetic", pickup: address, delivery: address, currency: "NGN", totalValue: 10000, weightKg: 1 });
      const transfer = () => payout.createTransfer({ amount: 20000, currency: "NGN", idempotencyKey: "synthetic", ownerId: "synthetic", ownerType: "merchant", recipientReference: "synthetic", traceId: "synthetic" });
      await init();
      await quote();
      await transfer();
      for (const path of calls) failureStatuses.set(path, 503);
      await assert.rejects(meta.sendMessage(message) as Promise<unknown>);
      await assert.rejects(async () => init());
      await assert.rejects(async () => quote());
      await assert.rejects(async () => transfer());
      failureStatuses.set(calls[0]!, 400);
      await assert.rejects(meta.sendMessage(message) as Promise<unknown>);
      const mockedRetry = observeWhatsAppProvider({ ...mockWhatsAppProvider, sendMessage: () => ({ providerMessageId: "synthetic", rawPayload: { status: "retry" } }) });
      await mockedRetry.sendMessage(message);
      const timeout = observeWhatsAppProvider({ ...mockWhatsAppProvider, async sendMessage() {
        throw new DOMException("Synthetic connection failure", "TimeoutError");
      } });
      await assert.rejects(timeout.sendMessage(message) as Promise<unknown>);
    });
    assert.equal(calls.length, 9);
    assert.deepEqual(attempts.map(({ capability, outcome }) => [capability, outcome]), [
      ["messaging", "accepted_pending"], ["payment", "accepted_pending"], ["logistics", "succeeded"], ["payout", "accepted_pending"],
      ["messaging", "retryable_failure"], ["payment", "final_failure"], ["logistics", "final_failure"], ["payout", "final_failure"],
      ["messaging", "final_failure"], ["messaging", "not_sent"], ["messaging", "unknown"],
    ]);
  } finally {
    await close(fake);
  }
});

test("Meta HTTP 500 telemetry follows the saved retry and final outbox dispositions", async () => {
  await withObservabilityDb(async (db) => {
    let calls = 0;
    const fake = createServer((_request, response) => {
      calls++;
      response.writeHead(500, { "content-type": "application/json" })
        .end(JSON.stringify({ error: { message: "Temporarily unavailable" } }));
    });
    const writer = createQueueTelemetryWriter(db, () => undefined);
    try {
      const provider = observeWhatsAppProvider(createMetaWhatsAppProvider({
        appSecret: "synthetic", accessToken: "synthetic", phoneNumberId: "synthetic", graphApiBaseUrl: await listen(fake),
      }));
      const now = new Date().toISOString();
      const { command } = await enqueueOutboxCommand<WhatsAppSendCommandPayload>(db, {
        commandType: "whatsapp_send", aggregateType: "synthetic", aggregateId: "meta-500", provider: provider.name,
        payload: { message: { toPhoneNumber: "+2348012340577", body: "Synthetic", messageType: "text" } },
        idempotencyKey: "meta-500", orderingSequence: 0, maxAttempts: 2, now,
      });
      const run = (time: string) => writer.observePass("test", () => runDurableWorkerOnce(db, {
        inbox: () => undefined,
        outbox: (claimed) => deliverWhatsAppOutboxCommand(db, claimed as typeof command, provider),
      }, { now: time }), (pass) => pass.outbox);
      const first = await run(now);
      assert.equal(first.outbox?.status, "retry");
      const second = await run(first.outbox!.nextAttemptAt);
      assert.equal(second.outbox?.status, "dead_letter");
      assert.equal(calls, 2);
      const deadline = performance.now() + 6_000;
      const samples = () => db.query("SELECT outcome, SUM(attempts)::int AS count FROM neo_provider_attempt_minutes GROUP BY outcome ORDER BY outcome");
      let rows = await samples();
      while (rows.reduce((sum, row) => sum + Number(row.count), 0) < 2 && performance.now() < deadline) {
        await delay(30);
        rows = await samples();
      }
      assert.deepEqual(rows, [{ outcome: "final_failure", count: 1 }, { outcome: "retryable_failure", count: 1 }]);
    } finally {
      await writer.close();
      await close(fake);
    }
  });
});

test("health cache reuses a recent result and dropped samples survive worker restart", async () => {
  await withObservabilityDb(async (db) => {
    const cached = queueOperationsHealth(db, "test");
    assert.equal(queueOperationsHealth(db, "test"), cached);
    await cached;
    const writer = createQueueTelemetryWriter(db, () => undefined);
    const id = randomUUID();
    writer.checkpoint(id, "worker", new Date().toISOString());
    try {
      await assert.rejects(writer.observePass("test", async () => {
        await measureProviderCall("messaging", async () => ({}), () => "succeeded");
        throw new Error("synthetic pass failure");
      }), /synthetic pass failure/);
      assert.equal(writer.dropped(), 1);
    } finally {
      await writer.close();
    }
    assert.deepEqual(await db.query("SELECT dropped FROM neo_worker_checkpoints WHERE instance_id = $1", [id]), [{ dropped: 1 }]);
  });
});

test("an erased stored parent cannot contribute a trace to a child or a trace read", async () => {
  await withObservabilityDb(async (db) => {
    const {event} = await receiveInboxEvent(db, {
      provider: "mock", eventType: "whatsapp_message", providerEventId: "r3-erased-synthetic",
      conversationKey: "r3-erased-synthetic", payload: {},
    });
    let childTrace: string | undefined;
    await runDurableWorkerOnce(db, {
      inbox: async () => {
        await db.execute("UPDATE inbox_events SET privacy_erased_at = created_at WHERE id = $1", [event.id]);
        // A legacy writer may still carry the old ID, even though the row is erased.
        await db.execute("UPDATE inbox_events SET trace_id = $1 WHERE id = $2", [event.traceId, event.id]);
        const child = await enqueueOutboxCommand(db, {
          commandType: "whatsapp_send", aggregateType: "synthetic", aggregateId: "r3-erased-child",
          payload: {}, provider: "mock", idempotencyKey: "r3-erased-child", orderingSequence: 0,
        });
        childTrace = child.command.traceId;
      },
      outbox: () => undefined,
    });
    assert.match(childTrace ?? "", /^trace_/);
    assert.notEqual(childTrace, event.traceId);
    assert.equal(await readQueueTrace(db, "neo", event.traceId), undefined);
  });
});

test("clean worker shutdown and checkpoint progress during an unsettled send", async () => {
  await withObservabilityDb(async (db) => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let settle!: () => void;
    const waiting = new Promise<void>((resolve) => { settle = resolve; });
    const app = createAppServer({
      db, env: { ...testEnv, WHATSAPP_DELIVERY_MODE: "outbox" },
      whatsappProvider: { ...mockWhatsAppProvider, async sendMessage() {
        entered();
        await waiting;
        return { providerMessageId: "r3-long-send-synthetic" };
      } },
    });
    try {
      const origin = await listen(app);
      const raw = JSON.stringify({ eventId: "r3-long-job", providerMessageId: "r3-long-job", fromPhoneNumber: "+2348000000577", messageType: "text", body: "hello" });
      const accepted = await fetch(origin + "/webhooks/whatsapp", { method: "POST", headers: {
        "content-type": "application/json", "x-neo-whatsapp-signature": createMockWhatsAppSignature(raw),
      }, body: raw });
      assert.equal(accepted.status, 200);
      await Promise.race([started, delay(6_000).then(() => Promise.reject(new Error("synthetic send did not start")))]);
      const initial = await db.queryOne<{ checked_at: Date }>("SELECT checked_at FROM neo_worker_checkpoints");
      assert.ok(initial);
      const deadline = performance.now() + 7_000;
      for (;;) {
        const next = await db.queryOne<{ checked_at: Date }>("SELECT checked_at FROM neo_worker_checkpoints");
        if (next && next.checked_at > initial.checked_at) break;
        assert.ok(performance.now() < deadline, "busy worker should record a new checkpoint");
        await delay(50);
      }
      assert.equal((await db.queryOne<{ status: string }>("SELECT status FROM outbox_commands WHERE lease_owner IS NOT NULL"))?.status, "processing");
    } finally {
      settle();
      await close(app);
    }
    assert.deepEqual(await db.query("SELECT stopped_at IS NOT NULL AS stopped FROM neo_worker_checkpoints"), [{ stopped: true }]);
  });
});

test("a lost drop-count write leaves provider health out of date", async () => {
  await withObservabilityDb(async (db) => {
    const writer = createQueueTelemetryWriter(db, () => undefined);
    const id = randomUUID();
    const start = new Date().toISOString();
    try {
      writer.checkpoint(id, "worker", start);
      const deadline = performance.now() + 2_000;
      while (!await db.queryOne("SELECT 1 FROM neo_worker_checkpoints WHERE instance_id = $1", [id])) {
        assert.ok(performance.now() < deadline);
        await delay(10);
      }
      await db.execute(`CREATE FUNCTION r3_refuse_provider() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'synthetic provider counter refusal'; END; $$;
        CREATE TRIGGER r3_refuse_provider BEFORE INSERT ON neo_provider_attempt_minutes
        FOR EACH ROW EXECUTE FUNCTION r3_refuse_provider();
        CREATE TRIGGER r3_refuse_drop_count BEFORE UPDATE OF dropped ON neo_worker_checkpoints
        FOR EACH ROW EXECUTE FUNCTION r3_refuse_provider()`);
      await writer.observePass("test", () => measureProviderCall("messaging", async () => ({}), () => "succeeded"));
      const droppedBy = performance.now() + 2_000;
      while ((await queueOperationsHealth(db, "test", start)).sections.providers.status !== "out_of_date") {
        assert.ok(performance.now() < droppedBy, "failed drop-count writes should expire the last checkpoint");
        await delay(10);
      }
      const health = await queueOperationsHealth(db, "test", start);
      assert.ok(writer.dropped() >= 2);
      assert.equal(health.sections.queue.status, "ok");
      assert.equal(health.sections.providers.status, "out_of_date");
      assert.equal(health.dropped, 0);
    } finally {
      await writer.close();
    }
  });
});

test("legacy outbox cleanup retires its trace and ordinary DELETE cannot remove retained evidence", async () => {
  await withObservabilityDb(async (db) => {
    const { command } = await enqueueOutboxCommand(db, {
      commandType: "whatsapp_send", aggregateType: "synthetic", aggregateId: "legacy-outbox-3",
      payload: {}, idempotencyKey: "legacy-outbox-3", orderingSequence: 0, provider: "mock",
    });
    await createPlatformLifecycleRecorder(db, {
      traceId: command.traceId, tenantId: command.tenantId, domain: "commerce", sourceType: "outbox_command", sourceId: command.id,
    }).record({ eventKey: "legacy-outbox-3", stage: "queue", outcome: "started", code: "queue.queued", occurredAt: command.createdAt });
    await db.transaction(async (tx) => {
      await tx.execute("ALTER TABLE outbox_commands DISABLE TRIGGER remove_erased_outbox_telemetry");
      await tx.execute("UPDATE outbox_commands SET idempotency_key = 'deleted:synthetic:' || id WHERE id = $1", [command.id]);
    });
    assert.deepEqual(await db.query("SELECT trace_id FROM outbox_commands WHERE id = $1", [command.id]), [{ trace_id: "[erased]" }]);
    await assert.rejects(db.execute("DELETE FROM platform_lifecycle_events WHERE source_id = $1", [command.id]), /immutable/);
    await db.execute("ALTER TABLE outbox_commands ENABLE TRIGGER remove_erased_outbox_telemetry");
    await db.execute("UPDATE outbox_commands SET trace_id = trace_id WHERE id = $1", [command.id]);
    assert.deepEqual(await db.query("SELECT id FROM platform_lifecycle_events WHERE source_id = $1", [command.id]), []);
  });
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
