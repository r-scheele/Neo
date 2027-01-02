import "./support/block-network";
import type { WhatsAppOutboundMessage } from "../src/shared/whatsapp-contracts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach, mock } from "node:test";

import { authorizeClosedBetaInbound, commerceWhatsAppAccessPolicy, homesClosedBetaPolicy, prepareClosedBetaInbound } from "../src/shared/closed-beta";
import { openDatabase, openTestDatabase, testPostgresDatabaseUrl, runMigrations, type AppDatabase } from "../src/shared/db";
import { receiveInboxEvent } from "../src/shared/durable-queue";
import type { PaymentProvider } from "../src/shared/payments";
import type { RuntimeEnv } from "../src/shared/env";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import {
  assertProviderCertification,
  assertProviderCertificationEvidenceTarget,
  createCertifiedPaymentProvider,
  createCertifiedWhatsAppProvider,
  createCertifiedUploadStorage,
  getProviderCertificationRun,
  providerCertificationOperationsPage,
  providerCertificationTargetsFromEnv,
  recordProviderCertification,
  requiredCertificationChecks,
  revokeProviderCertification,
  validProviderCertification,
  type ProviderCertificationCheck,
  type ProviderCertificationTarget,
} from "../src/shared/provider-certification";

const actor = { actorType: "system" as const, actorId: "provider-certification-test" };
const target: ProviderCertificationTarget = {
  environment: "production-lagos-1",
  capability: "payment",
  provider: "paystack",
  adapterVersion: "paystack:payments-v1",
  credentialVersion: "paystack-2026-07-a",
  callbackUrl: "https://api.neo.example/webhooks/paystack?ignored=secret",
};

// Certification fixtures must not expire as the wall clock advances.
beforeEach(() => mock.timers.enable({ apis: ["Date"], now: new Date("2026-07-20T00:00:00.000Z") }));
afterEach(() => mock.timers.reset());

test("certification pages match individual reads in at most two queries", async () => {
  await withDatabase(async db => {
    const first = await recordProviderCertification(db, passedInput(target, "first"));
    await recordProviderCertification(db, passedInput(target, "second"));
    await recordProviderCertification(db, passedInput({ ...target, environment: "staging" }, "other"));
    await revokeProviderCertification(db, { actor, certificationRunId: first.id, reason: "rotated" });

    const ids = await db.query<{ id: string }>(
      "SELECT id FROM provider_certification_runs WHERE environment = $1 ORDER BY completed_at DESC, id DESC",
      [target.environment],
    );
    const expected = await Promise.all(ids.map(({ id }) => getProviderCertificationRun(db, id)));
    const reads = mock.method(db, "query");
    assert.deepEqual(await providerCertificationOperationsPage(db, target.environment), expected);
    assert.ok(reads.mock.callCount() <= 2, `used ${reads.mock.callCount()} queries`);
  });
});

test("S3 storage requires new adapter certification and rejects an otherwise valid old approval", async () => {
  await withDatabase(async db => {
    const current = providerCertificationTargetsFromEnv({ APP_ENV: "production", APP_URL: "https://api.neo.example", UPLOAD_CREDENTIAL_VERSION: "storage-a" } as RuntimeEnv,
      { whatsapp: "meta", payment: "paystack", logistics: "manual", payout: "paystack" }).object_storage;
    assert.equal(current.adapterVersion, "minio-object-storage-v2");
    const previous = { ...current, adapterVersion: "minio-object-storage-v1" };
    const oldRun = await recordProviderCertification(db, passedInput(previous, "old-storage"));
    assert.equal((await validProviderCertification(db, previous))?.id, oldRun.id);
    assert.equal(await validProviderCertification(db, current), undefined);
    let puts = 0;
    const storage = createCertifiedUploadStorage(db, {
      async get() { return Buffer.from("existing"); }, async remove() {}, async put() { puts += 1; },
    }, { required: true, target: current });
    await assert.rejects(storage.put("new", { contentType: "image/png", data: Buffer.from("private") }), /disabled because/);
    assert.equal(puts, 0);
    assert.equal((await storage.get("existing")).toString(), "existing");
    await storage.remove("cleanup");
    await recordProviderCertification(db, passedInput(current, "new-storage"));
    await storage.put("new", { contentType: "image/png", data: Buffer.from("private") });
    assert.equal(puts, 1);
  });
});

test("records immutable exact-version certification evidence and rejects changed replay", async () => {
  await withDatabase(async (db) => {
    const run = await recordProviderCertification(db, passedInput(target, "cert-payment-a"));
    const replay = await recordProviderCertification(db, passedInput(target, "cert-payment-a"));
    assert.equal(run.id, replay.id);
    assert.equal(run.status, "passed");
    assert.equal(run.target.callbackUrl, "https://api.neo.example/webhooks/paystack");
    assert.equal((await validProviderCertification(db, run.target, "2026-07-20T00:00:00.000Z"))?.id, run.id);
    assert.equal((run.checks.find((check) => check.name === "credential_validation")?.evidence as { accessToken: string }).accessToken, "[REDACTED]");
    assert.equal((run.checks.find((check) => check.name === "credential_rotation")?.evidence as { message: string }).message, "[REDACTED]");
    assert.equal((await providerCertificationOperationsPage(db, "production-lagos-1")).length, 1);

    await assert.rejects(
      () => recordProviderCertification(db, passedInput({ ...target, credentialVersion: "paystack-2026-07-b" }, "cert-payment-a")),
      /different evidence/,
    );
    await assert.rejects(() => db.execute("UPDATE provider_certification_runs SET status = 'failed' WHERE id = $1", [run.id]), /immutable/i);
    await assert.rejects(() => db.execute("DELETE FROM provider_certification_checks WHERE certification_run_id = $1", [run.id]), /immutable/i);
  });
});

test("fails closed for missing, failed, expired, rotated, callback-changed, and revoked evidence", async () => {
  await withDatabase(async (db) => {
    await assert.rejects(() => assertProviderCertification(db, { required: true, target }), /disabled because/);
    const failed = await recordProviderCertification(db, {
      ...passedInput(target, "cert-failed"),
      checks: checksFor(target.capability, "callback_signature"),
    });
    assert.equal(failed.status, "failed");
    assert.equal(await validProviderCertification(db, target), undefined);

    const passed = await recordProviderCertification(db, passedInput(target, "cert-passed"));
    await assertProviderCertification(db, { required: true, target });
    assert.equal(await validProviderCertification(db, target, "2026-10-14T00:00:00.000Z"), undefined);
    assert.equal(await validProviderCertification(db, { ...target, credentialVersion: "paystack-2026-07-b" }), undefined);
    assert.equal(await validProviderCertification(db, { ...target, callbackUrl: "https://api2.neo.example/webhooks/paystack" }), undefined);

    await revokeProviderCertification(db, { actor, certificationRunId: passed.id, reason: "Credential rotation started." });
    await revokeProviderCertification(db, { actor, certificationRunId: passed.id, reason: "Repeated operational request." });
    const revoked = await getProviderCertificationRun(db, passed.id);
    assert.equal(revoked.revocationReason, "Credential rotation started.");
    await assert.rejects(() => assertProviderCertification(db, { required: true, target }), /disabled because/);
    assert.equal((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM audit_logs WHERE entity_id = $1", [passed.id]))?.count, 2);
  });
});

test("certified wrappers block new side effects while leaving callbacks, reads, and cleanup available", async () => {
  await withDatabase(async (db) => {
    let paymentCalls = 0;
    let storagePuts = 0;
    let storageGets = 0;
    let storageRemoves = 0;
    const provider: PaymentProvider = {
      name: "paystack",
      async initiatePayment() {
        paymentCalls += 1;
        return { providerReference: "paystack-ref", method: "payment_link", status: "pending", checkoutUrl: "https://pay.example/checkout" };
      },
      async getRefundStatus() { return { providerReference: "refund-ref", status: "not_found", observedAt: new Date().toISOString(), rawPayload: {} }; },
      parseWebhook() { return { eventId: "signed-event", providerReference: "paystack-ref", status: "confirmed", rawPayload: {} }; },
    };
    const gate = { required: true, target };
    const payment = createCertifiedPaymentProvider(db, provider, { payment: gate, refund: { required: true, target: { ...target, capability: "refund", adapterVersion: "paystack:refunds-v1" } } });
    const storage = createCertifiedUploadStorage(db, {
      async get() { storageGets += 1; return Buffer.from("safe-read"); },
      async put() { storagePuts += 1; },
      async remove() { storageRemoves += 1; },
    }, { required: true, target: { ...target, capability: "object_storage", provider: "minio", adapterVersion: "minio-object-storage-v1", credentialVersion: "minio-2026-07-a", callbackUrl: undefined } });

    assert.equal(payment.parseWebhook({}).eventId, "signed-event");
    assert.equal((await payment.getRefundStatus!({ providerReference: "refund-ref", idempotencyKey: "refund-key" })).status, "not_found");
    assert.equal((await storage.get("existing")).toString(), "safe-read");
    await storage.remove("cleanup");
    await assert.rejects(async () => await payment.initiatePayment({ orderId: "order", orderNumber: "NEO-1", amount: 100, currency: "NGN", method: "payment_link" }), /disabled because/);
    assert.equal(await payment.acceptsPayment!("+2348000000001"), false);
    await assert.rejects(() => storage.put("new", { contentType: "image/png", data: Buffer.from("x") }), /disabled because/);
    assert.equal(paymentCalls, 0);
    assert.equal(storagePuts, 0);
    assert.equal(storageGets, 1);
    assert.equal(storageRemoves, 1);

    await recordProviderCertification(db, passedInput(target, "cert-wrapper"));
    // Asking whether a payment would be let through never starts one.
    assert.equal(await payment.acceptsPayment!("+2348000000001"), true);
    assert.equal(paymentCalls, 0);
    await payment.initiatePayment({ orderId: "order", orderNumber: "NEO-1", amount: 100, currency: "NGN", method: "payment_link" });
    assert.equal(paymentCalls, 1);
  });
});

test("closed beta bypasses missing certification only for invited test writes", async () => {
  await withDatabase(async (db) => {
    let paymentCalls = 0;
    let refundCalls = 0;
    let whatsappCalls = 0;
    let whatsappUploads = 0;
    const provider: PaymentProvider = {
      name: "paystack",
      async initiatePayment() {
        paymentCalls += 1;
        return { providerReference: "paystack-beta", method: "payment_link", status: "pending" };
      },
      async createRefund() {
        refundCalls += 1;
        return { providerReference: "refund-beta", status: "pending", rawPayload: {} };
      },
      parseWebhook() { throw new Error("unused"); },
    };
    const beta = { enabled: true, phoneNumbers: new Set(["+2348000000001"]), sandboxLogisticsEnabled: true, sandboxPayoutsEnabled: true };
    const payment = createCertifiedPaymentProvider(db, provider, {
      payment: { required: true, target },
      refund: { required: true, target: { ...target, capability: "refund", adapterVersion: "paystack:refunds-v1" } },
    }, beta);
    const whatsapp = createCertifiedWhatsAppProvider(db, {
      ...mockWhatsAppProvider,
      async sendMessage(message) { whatsappCalls += 1; return { providerMessageId: `beta-${message.toPhoneNumber}` }; },
      uploadMedia() { whatsappUploads += 1; return { mediaId: `beta-media-${whatsappUploads}` }; },
    }, { required: true, target: { ...target, capability: "whatsapp", provider: "meta", adapterVersion: "meta-v1" } }, beta);

    assert.deepEqual([await payment.acceptsPayment!("+2348000000001"), await payment.acceptsPayment!("+2348000000002"), paymentCalls], [true, false, 0]);
    await payment.initiatePayment({ orderId: "order", orderNumber: "NEO-BETA", amount: 100, currency: "NGN", method: "payment_link", customerPhone: "+2348000000001" });
    await payment.createRefund!({ providerTransactionId: "1", providerReference: "pay", amount: 100, currency: "NGN", reason: "beta", idempotencyKey: "refund-beta" });
    await whatsapp.sendMessage({ toPhoneNumber: "+2348000000001", messageType: "text", body: "Beta" });
    await whatsapp.uploadMedia!({ data: Buffer.from("beta"), contentType: "image/jpeg", fileName: "beta.jpg", toPhoneNumber: "+2348000000001" });
    await assert.rejects(async () => await payment.initiatePayment({ orderId: "other", orderNumber: "NEO-OTHER", amount: 100, currency: "NGN", method: "payment_link", customerPhone: "+2348000000002" }), /disabled because/);
    await assert.rejects(async () => await whatsapp.sendMessage({ toPhoneNumber: "+2348000000002", messageType: "text", body: "Blocked" }), /disabled because/);
    await assert.rejects(async () => await whatsapp.uploadMedia!({ data: Buffer.from("blocked"), contentType: "image/jpeg", fileName: "blocked.jpg", toPhoneNumber: "+2348000000002" }), /disabled because/);
    const token = "invite_token_12345678901234567890";
    const linkedBeta = { ...beta, phoneNumbers: new Set<string>(), inviteToken: token, whatsappPhoneNumber: "+2347041074812" };
    const inbound = prepareClosedBetaInbound(linkedBeta, {
      fromPhoneNumber: "+2348000000002",
      body: `Hi Neo. Beta access: ${token}`,
      rawPayload: { body: `Hi Neo. Beta access: ${token}` },
    });
    const receipt = await receiveInboxEvent(db, {
      provider: "meta",
      eventType: "whatsapp_message",
      providerEventId: "linked-beta-provider-certification",
      conversationKey: inbound.fromPhoneNumber,
      payload: inbound,
    });
    assert.equal((await authorizeClosedBetaInbound(db, linkedBeta, inbound, receipt.event.id)).authorized, true);
    const linkedPayment = createCertifiedPaymentProvider(db, provider, {
      payment: { required: true, target },
      refund: { required: true, target: { ...target, capability: "refund", adapterVersion: "paystack:refunds-v1" } },
    }, linkedBeta);
    const linkedWhatsApp = createCertifiedWhatsAppProvider(db, {
      ...mockWhatsAppProvider,
      async sendMessage(message) { whatsappCalls += 1; return { providerMessageId: `linked-${message.toPhoneNumber}` }; },
      uploadMedia() { whatsappUploads += 1; return { mediaId: `linked-media-${whatsappUploads}` }; },
    }, { required: true, target: { ...target, capability: "whatsapp", provider: "meta", adapterVersion: "meta-v1" } }, linkedBeta);
    await linkedPayment.initiatePayment({ orderId: "linked", orderNumber: "NEO-LINKED", amount: 100, currency: "NGN", method: "payment_link", customerPhone: "+2348000000002" });
    await linkedWhatsApp.sendMessage({ toPhoneNumber: "+2348000000002", messageType: "text", body: "Linked" });
    await linkedWhatsApp.uploadMedia!({ data: Buffer.from("linked"), contentType: "image/jpeg", fileName: "linked.jpg", toPhoneNumber: "+2348000000002" });
    assert.deepEqual({ paymentCalls, refundCalls, whatsappCalls, whatsappUploads }, { paymentCalls: 2, refundCalls: 1, whatsappCalls: 2, whatsappUploads: 2 });
  });
});

test("rejects incomplete evidence and limits certification lifetime", async () => {
  assert.doesNotThrow(() => assertProviderCertificationEvidenceTarget({ capability: "payment", target }, target));
  assert.throws(
    () => assertProviderCertificationEvidenceTarget({ capability: "refund", target }, target),
    /capability must exactly match/,
  );
  assert.throws(
    () => assertProviderCertificationEvidenceTarget({ capability: "payment" }, target),
    /include its exact generated target/,
  );
  for (const changedTarget of [
    { ...target, capability: "refund" as const },
    { ...target, environment: "production-abuja-1" },
    { ...target, provider: "flutterwave" },
    { ...target, adapterVersion: "paystack:payments-v2" },
    { ...target, credentialVersion: "paystack-2026-07-b" },
    { ...target, callbackUrl: "https://api2.neo.example/webhooks/paystack" },
  ]) {
    assert.throws(
      () => assertProviderCertificationEvidenceTarget({ capability: "payment", target: changedTarget }, target),
      /target must exactly match/,
    );
  }
  await withDatabase(async (db) => {
    const input = passedInput(target, "cert-incomplete");
    await assert.rejects(() => recordProviderCertification(db, { ...input, checks: input.checks.slice(1) }), /missing required checks/);
    await assert.rejects(() => recordProviderCertification(db, { ...input, idempotencyKey: "cert-too-long", expiresAt: "2027-01-01T00:00:00.000Z" }), /no more than 90 days/);
    await assert.rejects(() => recordProviderCertification(db, passedInput({ ...target, credentialVersion: "sk_live_not-a-version" }, "cert-secret-label")), /not a credential value/);
  });
});

const postgresUrl = testPostgresDatabaseUrl();
test("Postgres records one immutable certification under concurrent replay", async () => {
  const schema = `neo_provider_cert_${crypto.randomUUID().replaceAll("-", "")}`;
  const first = openDatabase(postgresUrl, { schema, dropSchemaOnClose: false });
  let second: AppDatabase | undefined;
  try {
    await runMigrations(first);
    second = openDatabase(postgresUrl, { schema, dropSchemaOnClose: true });
    const [left, right] = await Promise.all([
      recordProviderCertification(first, passedInput(target, "cert-postgres-race")),
      recordProviderCertification(second, passedInput(target, "cert-postgres-race")),
    ]);
    assert.equal(left.id, right.id);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM provider_certification_runs WHERE idempotency_key = $1", [left.idempotencyKey]))?.count, 1);
    assert.equal((await first.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM provider_certification_checks WHERE certification_run_id = $1", [left.id]))?.count, requiredCertificationChecks(target.capability).length);
  } finally {
    await first.close();
    await second?.close();
  }
});

function passedInput(inputTarget: ProviderCertificationTarget, idempotencyKey: string) {
  return {
    actor,
    idempotencyKey,
    target: inputTarget,
    checks: checksFor(inputTarget.capability),
    startedAt: "2026-07-15T10:00:00.000Z",
    completedAt: "2026-07-15T10:15:00.000Z",
    expiresAt: "2026-10-13T10:15:00.000Z",
  };
}

function checksFor(capability: ProviderCertificationTarget["capability"], failed?: ProviderCertificationCheck["name"]): ProviderCertificationCheck[] {
  return requiredCertificationChecks(capability).map((name) => ({
    name,
    status: name === failed ? "failed" as const : "passed" as const,
    evidence: name === "credential_validation"
      ? { accessToken: "must-not-persist", account: "merchant-account" }
      : name === "credential_rotation"
        ? { message: "Bearer must-not-persist", traceId: `trace-${name}` }
        : { drill: name, traceId: `trace-${name}` },
    observedAt: "2026-07-15T10:10:00.000Z",
  }));
}

async function withDatabase(fn: (db: AppDatabase) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "neo-provider-certification-"));
  const db = openTestDatabase();
  try {
    await runMigrations(db);
    await fn(db);
  } finally {
    await db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("public staging access does not authorize unrelated templates or uploads", async () => {
  await withDatabase(async db => {
    const env = { APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: true, STAGING_PERSONAL_ITEMS_ENABLED: true,
      STAGING_OWNER_AUTH_TEMPLATE: "owner_auth:en" } as RuntimeEnv;
    const toPhoneNumber = "+447700900123";
    for (const policy of [commerceWhatsAppAccessPolicy(env), homesClosedBetaPolicy(env)]) {
      const provider = createCertifiedWhatsAppProvider(db, {
        ...mockWhatsAppProvider,
        uploadMedia() { throw new Error("unexpected upload"); },
      }, { required: true, target: { ...target, capability: "whatsapp", provider: "meta", adapterVersion: "meta-v1" } }, policy);
      await assert.rejects(async () => provider.prepareMessageSend!({ toPhoneNumber, messageType: "text", body: "unsolicited" }), /disabled because/);
      await assert.rejects(async () => provider.prepareMessageSend!({ toPhoneNumber, messageType: "image", mediaUrl: "https://example.test/photo" }), /disabled because/);
      await assert.rejects(async () => provider.prepareMessageSend!({ toPhoneNumber, messageType: "template",
        template: { name: "owner_auth", languageCode: "en" } }), /disabled because/);
      await assert.rejects(async () => provider.uploadMedia!({ toPhoneNumber, data: Buffer.from("test"),
        contentType: "image/jpeg", fileName: "test.jpg" }), /disabled because/);
    }
  });
});

test("public staging delivers a registration reply only for the message it answers", async () => {
  const { enqueueOutboxCommand, receiveInboxEvent } = await import("../src/shared/durable-queue");
  await withDatabase(async db => {
    const env = { APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: true } as RuntimeEnv;
    const phone = "+2348100101299";
    const provider = createCertifiedWhatsAppProvider(db, mockWhatsAppProvider,
      { required: true, target: { ...target, capability: "whatsapp", provider: "meta", adapterVersion: "meta-v1" } }, commerceWhatsAppAccessPolicy(env));
    let n = 0;
    // This file's clock is not the database's, and the reply window is judged by the database's.
    const inbound = async (patch: { tenantId?: string; domain?: string; conversationKey?: string; minutes?: number } = {}) => {
      const { event } = await receiveInboxEvent(db, { provider: "meta", eventType: "whatsapp_message", providerEventId: "reg-" + ++n,
        conversationKey: patch.conversationKey ?? "route-a:" + phone, domain: patch.domain ?? "neo-registration",
        tenantId: patch.tenantId ?? "tenant-a", payload: {} });
      await db.execute(`UPDATE inbox_events SET occurred_at = to_char((now() - make_interval(mins => $2::int)) AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') WHERE id=$1`, [event.id, patch.minutes ?? 1]);
      return event.id;
    };
    const queued = async (source: string, payloadSource = source) => {
      const key = "neo-registration-reply:" + source + (payloadSource === source ? "" : "");
      const { command } = await enqueueOutboxCommand(db, { tenantId: "tenant-a", domain: "neo-registration", commandType: "whatsapp_send",
        aggregateType: "neo_registration_delivery", aggregateId: key, payload: { kind: "help", sourceId: payloadSource },
        idempotencyKey: key, orderingSequence: 0, provider: "meta", traceId: key });
      await db.execute("UPDATE outbox_commands SET status='processing' WHERE id=$1", [command.id]);
      return { commandId: command.id, idempotencyKey: key, attempt: 1, timeoutMs: 1000, traceId: key };
    };
    const send = async (commandContext: Awaited<ReturnType<typeof queued>>, patch: object = {}) => await provider.prepareMessageSend!({
      messageType: "text", body: "asked for", toPhoneNumber: phone, channelAddress: { businessAccountId: "a", phoneNumberId: "p", routeId: "route-a" },
      commandContext, ...patch } as WhatsAppOutboundMessage);
    const refused = /disabled because/;

    const asked = await queued(await inbound());
    await send(asked);
    await assert.rejects(send(asked, { toPhoneNumber: "+2348100101300" }), refused, "wrong recipient");
    await assert.rejects(send(asked, { toPhoneNumber: "8100101299" }), refused, "a suffix is not the number");
    await assert.rejects(send(asked, { channelAddress: { businessAccountId: "a", phoneNumberId: "p", routeId: "route-b" } }), refused, "cross route");
    await assert.rejects(send(asked, { channelAddress: undefined }), refused, "no route");
    await assert.rejects(send(asked, { messageType: "template", template: { name: "other", languageCode: "en" } }), refused);
    for (const [label, patch] of [["another tenant", { tenantId: "tenant-b" }], ["another domain", { domain: "commerce" }],
      ["another route", { conversationKey: "route-b:" + phone }], ["window closed", { minutes: 25 * 60 }]] as const) {
      await assert.rejects(send(await queued(await inbound(patch))), refused, label);
    }
    await assert.rejects(send(await queued(await inbound(), await inbound())), refused, "payload answers a different message");
  });
});

test("open staging keeps chat files only in isolated staging storage, and only on the chat path", async () => {
  const { createChatUploadStorage, createCertifiedUploadStorage } = await import("../src/shared/provider-certification");
  const { closedBetaPolicy: policyFor } = await import("../src/shared/closed-beta");
  await withDatabase(async db => {
    const stored: string[] = [];
    const memory = { put(key: string) { stored.push(key); }, get() { throw new Error("unused"); }, remove() {} } as unknown as import("../src/shared/uploads").UploadStorage;
    const gate = { required: true, target: { ...target, capability: "object_storage" as const } };
    const open = { APP_ENV: "staging", STAGING_OPEN_ACCESS_ENABLED: true, CLOSED_BETA_PROVIDER_WRITES_ENABLED: true,
      MOCK_UPLOAD_PROVIDER: false, MINIO_BUCKET: "neo-staging", PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: ["neo-production"] } as RuntimeEnv;
    const file = { contentType: "image/jpeg", data: Buffer.from("x") };
    const put = async (env: RuntimeEnv) => await createChatUploadStorage(db, memory, gate, env, policyFor(env)).put("k", file);
    await put(open);
    await put({ ...open, MINIO_BUCKET: undefined, MOCK_UPLOAD_PROVIDER: true });
    assert.equal(stored.length, 2);
    for (const [label, patch] of [["closed staging", { STAGING_OPEN_ACCESS_ENABLED: false }],
      ["the production bucket", { MINIO_BUCKET: "Neo-Production" }], ["no forbidden list", { PRODUCTION_FORBIDDEN_STORAGE_BUCKETS: [] }],
      ["no bucket named", { MINIO_BUCKET: undefined }], ["local disk that also names the production bucket", { MOCK_UPLOAD_PROVIDER: true, MINIO_BUCKET: "neo-production" }],
      ["provider writes off", { CLOSED_BETA_PROVIDER_WRITES_ENABLED: false }]] as const) {
      await assert.rejects(put({ ...open, ...patch } as RuntimeEnv), /disabled because/, label);
    }
    // Web and staff uploads are composed as before: certification still required in staging.
    await assert.rejects(async () => await createCertifiedUploadStorage(db, memory, gate, undefined).put("k", file), /disabled because/);
    assert.equal(stored.length, 2);
  });
});
