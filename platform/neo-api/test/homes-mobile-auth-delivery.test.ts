import "./support/block-network";
import assert from "node:assert/strict";
import test from "node:test";
import { openTestDatabase, runMigrations, type AppDatabase } from "../src/shared/db";
import { claimNextOutboxCommand, enqueueOutboxCommand, getOutboxCommand, replayOutboxCommand, runDurableWorkerOnce, ProviderResponseError } from "../src/shared/durable-queue";
import { createRuntimeWorkerHandlers } from "../src/shared/provider-runtime";
import { mockPaymentProvider } from "../src/shared/payments";
import { mockLogisticsProvider } from "../src/shared/shipments";
import { mockConversationPlanner } from "../../../whatsapp/neo-commerce/src/commerce-conversation";
import { mockWhatsAppProvider } from "../src/shared/whatsapp-provider";
import { type WhatsAppOutboundMessage, type WhatsAppProvider } from "../src/shared/whatsapp-contracts";
import type { RuntimeEnv } from "../src/shared/env";
import type { ChannelRoute } from "../src/shared/platform/channel-routing";
import { consumeHomesMobileAuthChallenge, createHomesMobileAuthChallenge, deriveHomesMobileAuthCode } from "../src/homes/homes-mobile-auth";
import type { HomesMobileAuthDeliveryPayload } from "../src/homes/homes-mobile-auth-delivery";

const NOW = "2026-11-04T17:00:00.000Z";
const env: RuntimeEnv = { APP_ENV: "test", APP_URL: "http://127.0.0.1", RUN_LIVE_INTEGRATION_TESTS: false, MOCK_WHATSAPP_PROVIDER: true,
  MOCK_PAYMENT_PROVIDER: true, MOCK_LOGISTICS_PROVIDER: true, MOCK_AI_PROVIDER: true, MOCK_IDENTITY_PROVIDER: true, MOCK_UPLOAD_PROVIDER: true,
  HOMES_ENABLED: true, WHATSAPP_DELIVERY_MODE: "outbox", AUTH_SESSION_SECRET: "fixture-secret" };
const route: ChannelRoute = { schemaVersion: "neo-channel-route-v1", routeId: "homes-primary", tenantId: "neo-homes", domain: "homes", channel: "whatsapp",
  provider: "meta", accountId: "homes-account", addressId: "homes-number", environment: "test", enabled: true,
  eventContractVersion: "neo-homes-provider-events-v1", turnContractVersion: "neo-homes-whatsapp-turn-v1",
  operationalProfile: { displayAddress: "+2348000073999", credentialProfileId: "homes-local", credentialVersion: "local", featureProfileId: "homes", templateProfileId: "homes", flowProfileId: "homes", evidenceProfileId: "homes" } };

async function queued(db: AppDatabase, phone = "+2348000073001") {
  const challenge = await createHomesMobileAuthChallenge(db, { phoneNumber: phone, codeSecret: env.AUTH_SESSION_SECRET, now: NOW });
  const key = `homes_auth_challenge:${challenge.challengeId}`;
  const payload: HomesMobileAuthDeliveryPayload = { kind: "homes_mobile_auth_v1", challengeId: challenge.challengeId, routeId: route.routeId,
    sourceEventId: key, message: { messageType: "template", toPhoneNumber: phone } };
  const input = { tenantId: route.tenantId, domain: "homes", commandContractVersion: "neo-homes-provider-commands-v1", commandType: "whatsapp_send" as const,
    aggregateType: "homes_auth_challenge", aggregateId: challenge.challengeId, actionId: key, idempotencyKey: key, orderingSequence: 0, provider: "meta", payload, now: NOW };
  const { command } = await enqueueOutboxCommand(db, input);
  assert.equal((await enqueueOutboxCommand(db, input)).command.id, command.id);
  return { challenge, command };
}

function handlers(db: AppDatabase, provider: WhatsAppProvider, authEnv = env, authRoute: ChannelRoute | null = route) {
  return createRuntimeWorkerHandlers(db, { whatsappProvider: { ...mockWhatsAppProvider, sendMessage() { throw new Error("Wrong fallback provider"); } },
    paymentProvider: mockPaymentProvider, logisticsProvider: mockLogisticsProvider, conversationPlanner: mockConversationPlanner,
    whatsappDeliveryMode: "outbox", paymentDeliveryMode: "outbox", logisticsDeliveryMode: "outbox", automatedCommerceWritesEnabled: false,
    homesEnabled: true, homesMobileAuth: { env: authEnv, route: authRoute ?? undefined }, whatsappProvidersByRouteId: new Map([[route.routeId, provider]]) });
}

test("queued code derivation preserves leading zeroes and binds every identity component", () => {
  const args = ["fixture-secret", "neo-homes", "homes-primary", "+2348000073001", "challenge-7"] as const;
  assert.equal(deriveHomesMobileAuthCode(...args), "099333");
  for (let index = 0; index < args.length; index++) {
    const changed = [...args]; changed[index] += "changed";
    assert.notEqual(deriveHomesMobileAuthCode(changed[0], changed[1], changed[2], changed[3], changed[4]), "099333");
  }
  assert.throws(() => deriveHomesMobileAuthCode(" ", ...args.slice(1) as [string, string, string, string]));
});

test("real worker dispatch uses the Homes number and approved template without persisting an echoed code", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { challenge, command } = await queued(db);
    const sent: WhatsAppOutboundMessage[] = [];
    const provider = { ...mockWhatsAppProvider, name: "meta", sendMessage(message: WhatsAppOutboundMessage) { sent.push(message); return { providerMessageId: "wamid-auth-accepted", rawPayload: { echoed: message } }; } };
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "auth-worker", now: NOW });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].template?.name, "neo_homes_auth_v1");
    assert.equal(sent[0].template?.languageCode, "en_US");
    assert.deepEqual(sent[0].template?.components, [
      { type: "body", parameters: [{ type: "text", text: challenge.code }] },
      { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: challenge.code }] },
    ]);
    assert.deepEqual(sent[0].channelAddress, { businessAccountId: "homes-account", phoneNumberId: "homes-number", routeId: "homes-primary" });
    const saved = await getOutboxCommand(db, command.id);
    assert.equal(saved.status, "completed");
    assert.deepEqual(saved.response, { authSendStarted: true, accepted: true });
    assert.equal(JSON.stringify(saved).includes(challenge.code), false);
    assert.equal(Number((await db.queryOne<{ count: number }>("SELECT COUNT(*) AS count FROM message_events"))?.count), 0);
    assert.equal((await consumeHomesMobileAuthChallenge(db, { challengeId: challenge.challengeId, code: challenge.code, now: NOW })).canonicalPhone, sent[0].toPhoneNumber);
    await db.execute("UPDATE outbox_commands SET status='reconciling' WHERE id=$1", [command.id]);
    await replayOutboxCommand(db, command.id, { actorType: "admin", actorId: "local-ops" }, NOW);
    await runDurableWorkerOnce(db, handlers(db, provider), { workerId: "receipt-replay", now: NOW });
    assert.equal(sent.length, 1, "a confirmed receipt suppresses replay even after consumption");
  } finally { await db.close(); }
});

test("processing suppresses expired, consumed, exhausted, superseded and mismatched challenges", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  let sends = 0;
  const provider = { ...mockWhatsAppProvider, name: "meta", sendMessage() { sends++; return { providerMessageId: "must-not-send" }; } };
  try {
    const cases = ["expired", "consumed", "attempts", "superseded", "secret", "phone", "route", "tenant", "disabled", "missing-route", "admission"];
    for (const [index, kind] of cases.entries()) {
      const { challenge, command } = await queued(db, `+23480000731${String(index).padStart(2, "0")}`);
      if (kind === "expired") await db.execute("UPDATE homes_mobile_auth_challenges SET expires_at=$1 WHERE id=$2", [NOW, challenge.challengeId]);
      if (kind === "consumed") await consumeHomesMobileAuthChallenge(db, { challengeId: challenge.challengeId, code: challenge.code, now: NOW });
      if (kind === "attempts") await db.execute("UPDATE homes_mobile_auth_challenges SET attempts=5 WHERE id=$1", [challenge.challengeId]);
      if (kind === "superseded") await createHomesMobileAuthChallenge(db, { phoneNumber: challenge.canonicalPhone, codeSecret: env.AUTH_SESSION_SECRET, now: "2026-11-04T17:02:00.000Z" });
      if (kind === "phone") await db.execute("UPDATE homes_mobile_auth_challenges SET canonical_phone=$1 WHERE id=$2", ["+2348000073998", challenge.challengeId]);
      if (kind === "route") await db.execute("UPDATE homes_mobile_auth_challenges SET route_id='commerce-primary' WHERE id=$1", [challenge.challengeId]);
      if (kind === "tenant") await db.execute("UPDATE homes_mobile_auth_challenges SET tenant_id='another-tenant' WHERE id=$1", [challenge.challengeId]);
      const authEnv = kind === "secret" ? { ...env, AUTH_SESSION_SECRET: "rotated-secret" } : kind === "admission" ? { ...env, APP_ENV: "production" as const, HOMES_CLOSED_BETA_ENABLED: true, HOMES_CLOSED_BETA_PHONE_NUMBERS: [] } : env;
      const authRoute = kind === "disabled" ? { ...route, enabled: false } : kind === "missing-route" ? null : kind === "admission" ? { ...route, environment: "production" } : route;
      const worker = handlers(db, provider, authEnv, authRoute);
      await runDurableWorkerOnce(db, worker, { workerId: `guard-${kind}`, now: NOW });
      assert.match((await getOutboxCommand(db, command.id)).providerReference ?? "", /^superseded:/, kind);
    }
    assert.equal(sends, 0);
  } finally { await db.close(); }
});

test("send-start markers block crash reclaim and replay; provider errors cannot persist an echoed code", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  try {
    const { command } = await queued(db);
    let sends = 0;
    const provider = { ...mockWhatsAppProvider, name: "meta", sendMessage() { sends++; return { providerMessageId: "accepted-before-crash" }; } };
    const worker = handlers(db, provider);
    const claimed = await claimNextOutboxCommand(db, "crashing-worker", { now: NOW, leaseMs: 1 });
    await worker.outbox(claimed!);
    await runDurableWorkerOnce(db, worker, { workerId: "reclaimed", now: "2026-11-04T17:00:01.000Z" });
    assert.equal((await getOutboxCommand(db, command.id)).status, "reconciling");
    await replayOutboxCommand(db, command.id, { actorType: "admin", actorId: "local-ops" }, NOW);
    await runDurableWorkerOnce(db, worker, { workerId: "manual-replay", now: NOW });
    assert.equal(sends, 1);
    assert.equal((await getOutboxCommand(db, command.id)).status, "reconciling");
    const next = await queued(db, "+2348000073002");
    const failure = handlers(db, { ...provider, sendMessage(message: WhatsAppOutboundMessage) { throw new ProviderResponseError(JSON.stringify(message), { echo: message }, 400); } });
    await runDurableWorkerOnce(db, failure, { workerId: "provider-error", now: NOW });
    const saved = await getOutboxCommand(db, next.command.id);
    assert.equal(saved.status, "dead_letter");
    assert.equal(saved.errorType, "ProviderResponseError");
    assert.equal(saved.errorMessage, "WhatsApp verification was not accepted by the provider.");
    assert.deepEqual(saved.response, { authSendStarted: true });
    assert.equal(JSON.stringify(saved).includes(next.challenge.code), false);
    const timeout = await queued(db, "+2348000073003");
    await runDurableWorkerOnce(db, handlers(db, { ...provider, sendMessage(message: WhatsAppOutboundMessage) { throw new Error(`timeout ${JSON.stringify(message)}`); } }), { workerId: "timeout", now: NOW });
    const unknown = await getOutboxCommand(db, timeout.command.id);
    assert.equal(unknown.status, "reconciling");
    assert.equal(unknown.errorMessage, "WhatsApp verification delivery outcome is unknown.");
    assert.equal(JSON.stringify(unknown).includes(timeout.challenge.code), false);
  } finally { await db.close(); }
});

test("receipts containing the current code stay private and cannot trigger another send after replay", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  try {
    for (const [index, prefix] of ["", "echo-"].entries()) {
      const { challenge, command } = await queued(db, `+23480000732${String(index).padStart(2, "0")}`);
      let sends = 0;
      const worker = handlers(db, { ...mockWhatsAppProvider, name: "meta", sendMessage() { sends++; return { providerMessageId: prefix + challenge.code }; } });
      await runDurableWorkerOnce(db, worker, { workerId: `echo-${index}`, now: NOW });
      const saved = await getOutboxCommand(db, command.id);
      assert.equal(saved.status, "reconciling");
      assert.equal(saved.providerReference, undefined);
      assert.equal(JSON.stringify(saved).includes(challenge.code), false);
      await replayOutboxCommand(db, command.id, { actorType: "admin", actorId: "local-ops" }, NOW);
      await runDurableWorkerOnce(db, worker, { workerId: `echo-replay-${index}`, now: NOW });
      assert.equal(sends, 1);
      assert.equal((await getOutboxCommand(db, command.id)).status, "reconciling");
      assert.equal(JSON.stringify(await db.query("SELECT * FROM audit_logs")).includes(challenge.code), false);
      assert.equal(JSON.stringify(await db.query("SELECT * FROM platform_lifecycle_events")).includes(challenge.code), false);
    }
  } finally { await db.close(); }
});

test("a started send stays unknown when its code has expired by the time the queue returns to it", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const db = openTestDatabase(); await runMigrations(db);
  try {
    let sends = 0;
    const provider = { ...mockWhatsAppProvider, name: "meta", sendMessage() { sends++; return { providerMessageId: "accepted-" + sends }; } };
    const worker = handlers(db, provider);
    const later = "2026-11-04T18:00:00.000Z";
    // The worker dies after the send and before the queue records it.
    const crashed = await queued(db);
    await worker.outbox((await claimNextOutboxCommand(db, "crashing-worker", { now: NOW, leaseMs: 1 }))!);
    // An operator replays an unknown outcome after the code has expired.
    const replayed = await queued(db, "+2348000073002");
    const timeout = handlers(db, { ...provider, sendMessage() { sends++; throw new Error("timeout"); } });
    const receipt = await queued(db, "+2348000073003");
    const unsent = await queued(db, "+2348000073004");
    const only = async (id: string, run = worker) => {
      await db.execute("UPDATE outbox_commands SET next_attempt_at=$1 WHERE id=$2", [NOW, id]);
      await runDurableWorkerOnce(db, run, { workerId: "worker-" + id, now: NOW });
    };
    await db.execute("UPDATE outbox_commands SET next_attempt_at=$1 WHERE id IN ($2,$3)", [later, receipt.command.id, unsent.command.id]);
    await runDurableWorkerOnce(db, timeout, { workerId: "timeout", now: NOW });
    assert.equal((await getOutboxCommand(db, replayed.command.id)).status, "reconciling");
    await only(receipt.command.id);
    assert.equal((await getOutboxCommand(db, receipt.command.id)).status, "completed");
    assert.equal(sends, 3);

    context.mock.timers.setTime(Date.parse(later));
    await replayOutboxCommand(db, replayed.command.id, { actorType: "admin", actorId: "local-ops" }, later);
    for (let turn = 0; turn < 4; turn++) await runDurableWorkerOnce(db, worker, { workerId: "after-expiry-" + turn, now: later });

    for (const { command } of [crashed, replayed]) {
      const saved = await getOutboxCommand(db, command.id);
      assert.equal(saved.status, "reconciling");
      assert.equal(saved.providerReference, undefined);
      assert.deepEqual(saved.response, { authSendStarted: true });
    }
    // Nothing was started for this one, so it is still safely skipped. The accepted receipt is untouched.
    assert.match((await getOutboxCommand(db, unsent.command.id)).providerReference ?? "", /^superseded:/);
    const accepted = await getOutboxCommand(db, receipt.command.id);
    assert.equal(accepted.status, "completed");
    assert.equal(accepted.providerReference, "accepted-3");
    assert.equal(sends, 3, "nothing is sent twice");
  } finally { await db.close(); }
});
