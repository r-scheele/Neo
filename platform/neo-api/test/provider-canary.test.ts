import assert from "node:assert/strict";
import test from "node:test";

import type { RuntimeEnv } from "../src/shared/env";
import type { PaymentProvider } from "../src/shared/payments";
import {
  parseProviderCanaryCommand,
  runProviderCanary,
  type ProviderCanaryDependencies,
  type ProviderCanaryLogisticsFixture,
  type ProviderCanaryOperatorObservations,
} from "../src/shared/provider-canary";
import { requiredCertificationChecks } from "../src/shared/provider-certification";
import type { LogisticsProvider } from "../src/shared/shipments";
import type { MinioCanaryStorage } from "../src/shared/uploads";
import type { WhatsAppProvider } from "../src/shared/whatsapp-contracts";

test("safe Meta probes produce complete redacted evidence without claiming manual checks", async () => {
  const evidence = await runProviderCanary(env(), {
    capability: "whatsapp",
    confirmedEnvironment: "production-lagos-1",
  }, { now: clock(), metaCredentialProbe: successfulProbe });

  assert.deepEqual(evidence.checks.map((check) => check.name), requiredCertificationChecks("whatsapp"));
  assert.equal(check(evidence, "credential_validation").status, "passed");
  assert.equal(check(evidence, "credential_rotation").status, "failed");
  assert.equal((check(evidence, "credential_rotation").evidence as { manualRequired: boolean }).manualRequired, true);
  assert.equal(check(evidence, "timeout").status, "passed");
  assert.equal(check(evidence, "recovery").status, "passed");
  assert.equal(check(evidence, "callback_signature").status, "failed");
  assert.equal((check(evidence, "callback_signature").evidence as { manualRequired: boolean }).manualRequired, true);
  assert.equal(evidence.summary.readyToRecord, false);
  assert.deepEqual(evidence.summary.externalActions, []);
  const serialized = JSON.stringify(evidence);
  assert.doesNotMatch(serialized, /sk_live_supersecret|Bearer secret/i);
  assert.match(serialized, /\[REDACTED\]/);
});

test("live canaries reject implicit local or unversioned targets before contacting a provider", async () => {
  let probes = 0;
  const dependencies: ProviderCanaryDependencies = {
    now: clock(),
    async metaCredentialProbe() {
      probes += 1;
      return { accountIdPresent: true };
    },
    async paymentCredentialProbe() {
      probes += 1;
      return { accountIdPresent: true };
    },
    async logisticsCredentialProbe() {
      probes += 1;
      return { accountIdPresent: true };
    },
    async objectStorageCredentialProbe() {
      probes += 1;
      return { accountIdPresent: true };
    },
  };
  const { PROVIDER_CERTIFICATION_ENVIRONMENT: _environment, ...implicitEnvironment } = env();
  await assert.rejects(() => runProviderCanary(implicitEnvironment, {
    capability: "whatsapp",
    confirmedEnvironment: "production",
  }, dependencies), /explicit PROVIDER_CERTIFICATION_ENVIRONMENT/);
  await assert.rejects(() => runProviderCanary({ ...env(), PROVIDER_CERTIFICATION_ENVIRONMENT: "local" }, {
    capability: "whatsapp",
    confirmedEnvironment: "local",
  }, dependencies), /deployed certification environment/);
  for (const [capability, credentialVersion] of [
    ["whatsapp", "META_CREDENTIAL_VERSION"],
    ["meta_catalogue", "META_CREDENTIAL_VERSION"],
    ["payment", "PAYMENT_CREDENTIAL_VERSION"],
    ["refund", "PAYMENT_CREDENTIAL_VERSION"],
    ["logistics", "LOGISTICS_CREDENTIAL_VERSION"],
    ["object_storage", "UPLOAD_CREDENTIAL_VERSION"],
    ["identity", "IDENTITY_CREDENTIAL_VERSION"],
  ] as const) {
    await assert.rejects(() => runProviderCanary({ ...env(), [credentialVersion]: undefined }, {
      capability,
      confirmedEnvironment: "production-lagos-1",
    }, dependencies), /credential-version label/);
  }
  assert.equal(probes, 0);
});

test("identity canary validates Dojah credentials without persisting returned identity fields", async () => {
  const evidence = await runProviderCanary(env(), {
    capability: "identity",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "dojah",
  }, { now: clock(), identityCredentialProbe: successfulProbe });
  assert.deepEqual(evidence.checks.map((check) => check.name), requiredCertificationChecks("identity"));
  assert.equal(check(evidence, "credential_validation").status, "passed");
  assert.equal(check(evidence, "timeout").status, "passed");
  assert.equal(check(evidence, "recovery").status, "passed");
  assert.doesNotMatch(JSON.stringify(evidence), /70123456789|legal_name|registered_phone/i);
});

test("WhatsApp canary sends only to the exact configured recipient and hashes the provider reference", async () => {
  const sends: Array<{ toPhoneNumber: string; body?: string }> = [];
  const whatsappProvider = fakeWhatsAppProvider(async (message) => {
    sends.push({ toPhoneNumber: message.toPhoneNumber, body: message.body });
    return { providerMessageId: "wamid.raw-secret-reference" };
  });
  const dependencies = { now: clock(), metaCredentialProbe: successfulProbe, whatsappProvider };

  await assert.rejects(() => runProviderCanary(env(), {
    capability: "whatsapp",
    confirmedEnvironment: "production-lagos-1",
    sendWhatsAppMessage: true,
    confirmedRecipient: "+2348000000000",
  }, dependencies), /exactly match/);
  // The staging reminder test could not count what this send costs.
  await assert.rejects(() => runProviderCanary({ ...env(), STAGING_REMINDER_SENDS: "1:+2348111111111" }, {
    capability: "whatsapp", confirmedEnvironment: "production-lagos-1", sendWhatsAppMessage: true, confirmedRecipient: "+2348111111111",
  }, dependencies), /STAGING_REMINDER_SENDS/);
  assert.equal(sends.length, 0);

  const evidence = await runProviderCanary(env(), {
    capability: "whatsapp",
    confirmedEnvironment: "production-lagos-1",
    sendWhatsAppMessage: true,
    confirmedRecipient: "+2348111111111",
  }, dependencies);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.toPhoneNumber, "+2348111111111");
  assert.deepEqual(evidence.summary.externalActions, ["attempted_one_whatsapp_test_message"]);
  assert.equal(check(evidence, "retry").status, "failed");
  assert.doesNotMatch(JSON.stringify(evidence), /wamid\.raw-secret-reference/);
});

test("payment canary requires exact provider confirmation and bounds the hosted checkout", async () => {
  const initiations: Array<Parameters<PaymentProvider["initiatePayment"]>[0]> = [];
  const paymentProvider = fakePaymentProvider({
    async initiatePayment(input) {
      initiations.push(input);
      return { providerReference: "paystack-raw-reference", method: "payment_link", status: "pending", checkoutUrl: "https://checkout.example/secret" };
    },
  });
  const dependencies = { now: clock(), paymentCredentialProbe: successfulProbe, paymentProvider };
  await assert.rejects(() => runProviderCanary(env(), {
    capability: "payment",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "flutterwave",
    initializePayment: true,
    customerEmail: "canary@example.com",
  }, dependencies), /exactly match/);
  assert.equal(initiations.length, 0);

  const evidence = await runProviderCanary(env(), {
    capability: "payment",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "paystack",
    initializePayment: true,
    customerEmail: "CANARY@example.com",
    amount: 500,
  }, dependencies);
  assert.equal(initiations.length, 1);
  assert.equal(initiations[0]?.amount, 500);
  assert.equal(initiations[0]?.customerEmail, "canary@example.com");
  assert.equal(initiations[0]?.callbackUrl, "https://api.neo.example/webhooks/paystack");
  assert.equal(initiations[0]?.idempotencyKey, initiations[0]?.orderId);
  assert.deepEqual(evidence.summary.externalActions, ["attempted_one_hosted_checkout_initialization"]);
  assert.equal(check(evidence, "retry").status, "failed");
  assert.doesNotMatch(JSON.stringify(evidence), /paystack-raw-reference|checkout\.example/);
  await assert.rejects(() => runProviderCanary(env(), {
    capability: "payment",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "paystack",
    initializePayment: true,
    customerEmail: "canary@example.com",
    amount: 10_001,
  }, dependencies), /between 100 and 10000/);
});

test("refund canary reads back the exact result and fails reconciliation on amount drift", async () => {
  let requestedAmount = 0;
  const paymentProvider = fakePaymentProvider({
    async createRefund(input) {
      requestedAmount = input.amount;
      assert.equal(input.providerReference, "payment-reference");
      assert.equal(input.providerTransactionId, "provider-transaction-id");
      return { providerReference: "refund-raw-reference", status: "pending", rawPayload: {} };
    },
    async getRefundStatus() {
      return { providerReference: "refund-raw-reference", status: "pending", amount: requestedAmount + 1, currency: "NGN", observedAt: "2026-07-15T10:00:00.000Z", rawPayload: {} };
    },
  });
  const evidence = await runProviderCanary(env(), {
    capability: "refund",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "paystack",
    executeRefund: true,
    providerReference: "payment-reference",
    providerTransactionId: "provider-transaction-id",
    refundReason: "Phase 4.6 designated canary",
    amount: 300,
  }, { now: clock(), paymentCredentialProbe: successfulProbe, paymentProvider });

  assert.equal(requestedAmount, 300);
  assert.equal(check(evidence, "reconciliation").status, "failed");
  assert.equal((check(evidence, "reconciliation").evidence as { amountMatched: boolean }).amountMatched, false);
  assert.deepEqual(evidence.summary.externalActions, ["attempted_one_exact_refund_canary"]);
  assert.doesNotMatch(JSON.stringify(evidence), /refund-raw-reference/);
});

test("failed current credentials return failed evidence and skip requested mutations", async () => {
  let sends = 0;
  const whatsappProvider = fakeWhatsAppProvider(async () => {
    sends += 1;
    return { providerMessageId: "must-not-exist" };
  });
  const evidence = await runProviderCanary(env(), {
    capability: "whatsapp",
    confirmedEnvironment: "production-lagos-1",
    sendWhatsAppMessage: true,
    confirmedRecipient: "+2348111111111",
  }, {
    now: clock(),
    whatsappProvider,
    async metaCredentialProbe(input) {
      if (input.credential === "invalid") throw namedError("CredentialRejectedError");
      if (input.timeoutMs === 1) throw namedError("TimeoutError");
      throw namedError("CredentialRejectedError");
    },
  });
  assert.equal(sends, 0);
  assert.equal(check(evidence, "credential_validation").status, "failed");
  assert.equal(check(evidence, "recovery").status, "failed");
  assert.deepEqual(evidence.summary.externalActions, []);
  assert.match(JSON.stringify(check(evidence, "retry").evidence), /skipped/);
});

test("reviewed observations must match the exact target and can complete otherwise manual evidence", async () => {
  const baseline = await runProviderCanary(env(), {
    capability: "meta_catalogue",
    confirmedEnvironment: "production-lagos-1",
  }, { now: clock(), metaCredentialProbe: successfulProbe });
  const observations: ProviderCanaryOperatorObservations = {
    live: true,
    target: baseline.target,
    reviewedBy: "operations-owner",
    sourceReference: "incident-window-2026-07-15",
    checks: requiredCertificationChecks("meta_catalogue").map((name) => ({
      name,
      status: "passed",
      evidence: { observation: `Reviewed ${name}`, accessToken: "Bearer secret" },
      observedAt: "2026-07-15T09:59:00.000Z",
    })),
  };
  await assert.rejects(() => runProviderCanary(env(), {
    capability: "meta_catalogue",
    confirmedEnvironment: "production-lagos-1",
    operatorObservations: { ...observations, target: { ...observations.target, credentialVersion: "different" } },
  }, { now: clock(), metaCredentialProbe: successfulProbe }), /exact canary target/);

  const evidence = await runProviderCanary(env(), {
    capability: "meta_catalogue",
    confirmedEnvironment: "production-lagos-1",
    operatorObservations: observations,
  }, { now: clock(), metaCredentialProbe: successfulProbe });
  assert.equal(evidence.summary.readyToRecord, true);
  assert.equal(evidence.summary.failed, 0);
  assert.equal(evidence.startedAt, "2026-07-15T09:59:00.000Z");
  assert.doesNotMatch(JSON.stringify(evidence), /Bearer secret/);
  assert.match(JSON.stringify(evidence), /operator-reviewed/);
  await assert.rejects(() => runProviderCanary(env(), {
    capability: "meta_catalogue",
    confirmedEnvironment: "production-lagos-1",
    operatorObservations: {
      ...observations,
      checks: [{ ...observations.checks[0]!, observedAt: "2026-07-15T12:00:00.000Z" }],
    },
  }, { now: clock(), metaCredentialProbe: successfulProbe }), /cannot be in the future/);
});

test("logistics canary performs one exact quote and cannot book a shipment", async () => {
  const quotes: Array<Parameters<LogisticsProvider["quoteShipment"]>[0]> = [];
  let bookings = 0;
  const logisticsProvider: LogisticsProvider = {
    name: "kwik",
    async quoteShipment(input) {
      quotes.push(input);
      return { providerReference: "kwik-sensitive-quote", fee: 250_000, currency: "NGN", promisedDeliveryWindow: "Same day" };
    },
    async createShipment() {
      bookings += 1;
      throw new Error("must not book");
    },
    parseTrackingWebhook() { throw new Error("not used"); },
  };
  const fixture = logisticsFixture();
  const dependencies = { now: clock(), logisticsCredentialProbe: successfulProbe, logisticsProvider };
  await assert.rejects(() => runProviderCanary(env(), {
    capability: "logistics",
    confirmedEnvironment: "production-lagos-1",
    quoteShipment: true,
    logisticsFixture: fixture,
  }, dependencies), /confirm-provider=kwik/);
  assert.equal(quotes.length, 0);

  const evidence = await runProviderCanary(env(), {
    capability: "logistics",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "kwik",
    quoteShipment: true,
    logisticsFixture: fixture,
  }, dependencies);
  assert.equal(quotes.length, 1);
  assert.equal(bookings, 0);
  assert.equal(quotes[0]?.pickup.line1, "1 Canary Pickup Road");
  assert.equal(quotes[0]?.delivery.line1, "2 Canary Delivery Road");
  assert.equal(quotes[0]?.totalValue, 10_000);
  assert.deepEqual(evidence.summary.externalActions, ["attempted_one_designated_logistics_quote"]);
  assert.equal(check(evidence, "credential_validation").status, "passed");
  assert.equal(check(evidence, "retry").status, "failed");
  const serialized = JSON.stringify(evidence);
  assert.doesNotMatch(serialized, /kwik-sensitive-quote|Canary Pickup Road|Canary Delivery Road|\+2348111111111/);
  await assert.rejects(() => runProviderCanary(env(), {
    capability: "logistics",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "kwik",
    quoteShipment: true,
    logisticsFixture: { ...fixture, environment: "different" },
  }, dependencies), /exact canary environment and provider/);
  assert.equal(quotes.length, 1);
});

test("default Kwik and Sendbox credential probes use non-mutating provider reads", async () => {
  const originalFetch = globalThis.fetch;
  try {
    let kwikCalls = 0;
    globalThis.fetch = async (input, init) => {
      kwikCalls += 1;
      assert.equal(new URL(String(input)).pathname.endsWith("/vendor_login"), true);
      assert.equal(init?.method, "POST");
      const body = JSON.parse(String(init?.body)) as { email: string };
      if (body.email === "invalid-provider-canary-client") return Response.json({ status: false }, { status: 401 });
      if (kwikCalls === 3) throw namedError("TimeoutError");
      return Response.json({ status: true, data: { access_token: "must-not-persist", vendor_details: { vendor_id: 1, user_id: 2 } } });
    };
    const kwikEnv = {
      ...env(),
      KWIK_API_BASE_URL: "https://api.kwik.example/",
      KWIK_CLIENT_ID: "kwik-client",
      KWIK_CLIENT_SECRET: "kwik-secret",
      KWIK_WEBHOOK_SECRET: "kwik-webhook",
    };
    const kwikEvidence = await runProviderCanary(kwikEnv, {
      capability: "logistics",
      confirmedEnvironment: "production-lagos-1",
    }, { now: clock() });
    assert.equal(kwikCalls, 4);
    assert.equal(check(kwikEvidence, "credential_validation").status, "passed");
    assert.equal(check(kwikEvidence, "timeout").status, "passed");
    assert.doesNotMatch(JSON.stringify(kwikEvidence), /must-not-persist|kwik-secret/);

    let sendboxCalls = 0;
    globalThis.fetch = async (input, init) => {
      sendboxCalls += 1;
      assert.equal(new URL(String(input)).pathname.endsWith("/shipping/shipments"), true);
      assert.equal(init?.method, undefined);
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization === "invalid-provider-canary-credential") return Response.json({ title: "unauthorized" }, { status: 401 });
      if (sendboxCalls === 3) throw namedError("TimeoutError");
      return Response.json({ results: [] });
    };
    const sendboxEvidence = await runProviderCanary({
      ...env(),
      LOGISTICS_PROVIDER: "sendbox",
      SENDBOX_API_BASE_URL: "https://live.sendbox.example/",
      SENDBOX_API_KEY: "sendbox-secret",
      SENDBOX_WEBHOOK_SECRET: "sendbox-webhook",
    }, {
      capability: "logistics",
      confirmedEnvironment: "production-lagos-1",
    }, { now: clock() });
    assert.equal(sendboxCalls, 4);
    assert.equal(check(sendboxEvidence, "credential_validation").status, "passed");
    assert.equal(check(sendboxEvidence, "timeout").status, "passed");
    assert.doesNotMatch(JSON.stringify(sendboxEvidence), /sendbox-secret/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("object-storage canary replays one synthetic key and proves cleanup", async () => {
  const objects = new Map<string, Buffer>();
  let puts = 0;
  let gets = 0;
  let removes = 0;
  const objectStorage: MinioCanaryStorage = {
    async bucketExists() { return true; },
    async objectExists(key) { return objects.has(key); },
    async put(key, file) { puts += 1; objects.set(key, Buffer.from(file.data)); },
    async get(key) { gets += 1; const value = objects.get(key); if (!value) throw namedError("NotFound"); return Buffer.from(value); },
    async remove(key) { removes += 1; objects.delete(key); },
  };
  const evidence = await runProviderCanary(env(), {
    capability: "object_storage",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "minio",
    exerciseObjectStorage: true,
  }, { now: clock(), objectStorageCredentialProbe: successfulProbe, objectStorage });

  assert.equal(puts, 2);
  assert.equal(gets, 2);
  assert.equal(removes, 1);
  assert.equal(objects.size, 0);
  assert.equal(check(evidence, "credential_validation").status, "passed");
  assert.equal(check(evidence, "duplicate_delivery").status, "passed");
  assert.equal(check(evidence, "retry").status, "passed");
  assert.equal(check(evidence, "rollback").status, "failed");
  assert.equal((check(evidence, "rollback").evidence as { objectRemains: boolean }).objectRemains, false);
  assert.equal((check(evidence, "rollback").evidence as { manualRequired: boolean }).manualRequired, true);
  assert.equal(check(evidence, "timeout").status, "failed");
  assert.deepEqual(evidence.summary.externalActions, ["attempted_one_object_storage_put_read_retry_remove_lifecycle"]);
  assert.doesNotMatch(JSON.stringify(evidence), /provider-canary\//);
});

test("object-storage canary reports cleanup failure without claiming rollback", async () => {
  const objects = new Map<string, Buffer>();
  const objectStorage: MinioCanaryStorage = {
    async bucketExists() { return true; },
    async objectExists(key) { return objects.has(key); },
    async put(key, file) { objects.set(key, Buffer.from(file.data)); },
    async get(key) { return Buffer.from(objects.get(key)!); },
    async remove() { throw namedError("ProviderUnavailableError"); },
  };
  const evidence = await runProviderCanary(env(), {
    capability: "object_storage",
    confirmedEnvironment: "production-lagos-1",
    confirmedProvider: "minio",
    exerciseObjectStorage: true,
  }, { now: clock(), objectStorageCredentialProbe: successfulProbe, objectStorage });
  assert.equal(check(evidence, "rollback").status, "failed");
  assert.match(JSON.stringify(check(evidence, "rollback").evidence), /cleanup could not be proven/);
  assert.equal(objects.size, 1);
});

test("canary CLI parser rejects ambiguous flags and preserves explicit confirmations", () => {
  const command = parseProviderCanaryCommand([
    "payment",
    "--confirm-live=production-lagos-1",
    "--output=/secure/evidence.json",
    "--initialize-payment",
    "--confirm-provider=paystack",
    "--customer-email=canary@example.com",
    "--amount=500",
  ]);
  assert.equal(command.options.capability, "payment");
  assert.equal(command.options.initializePayment, true);
  assert.equal(command.options.amount, 500);
  assert.equal(command.outputPath, "/secure/evidence.json");
  assert.equal(command.overwrite, false);
  const logistics = parseProviderCanaryCommand([
    "logistics",
    "--confirm-live=production-lagos-1",
    "--output=/secure/logistics.json",
    "--quote-shipment",
    "--confirm-provider=kwik",
    "--logistics-fixture=/secure/logistics-fixture.json",
  ]);
  assert.equal(logistics.options.quoteShipment, true);
  assert.equal(logistics.logisticsFixtureFile, "/secure/logistics-fixture.json");
  assert.throws(() => parseProviderCanaryCommand(["payment", "refund", "--confirm-live=production-lagos-1", "--output=x"]), /Capability/);
  assert.throws(() => parseProviderCanaryCommand(["payment", "--confirm-live=production-lagos-1", "--output=x", "--unknown"]), /Unknown canary option/);
  assert.throws(() => parseProviderCanaryCommand(["payment", "--confirm-live=production-lagos-1", "--output=x", "--output=y"]), /Duplicate canary option/);
  assert.throws(() => parseProviderCanaryCommand(["payment", "--confirm-live=production-lagos-1", "--output=x", "--overwrite=false"]), /boolean flag/);
  assert.throws(() => parseProviderCanaryCommand(["logistics", "--confirm-live=production-lagos-1", "--output=x", "--quote-shipment"]), /requires --logistics-fixture/);
  assert.throws(() => parseProviderCanaryCommand(["payment", "--confirm-live=production-lagos-1", "--output=x", "--exercise-object-storage"]), /object_storage capability/);
});

function env(): RuntimeEnv {
  return {
    APP_ENV: "production",
    APP_URL: "https://neo.example",
    API_URL: "https://api.neo.example",
    DATABASE_URL: "postgresql://neo:secret@db/neo",
    RUN_LIVE_INTEGRATION_TESTS: false,
    MOCK_WHATSAPP_PROVIDER: false,
    MOCK_PAYMENT_PROVIDER: false,
    MOCK_LOGISTICS_PROVIDER: false,
    MOCK_AI_PROVIDER: true,
    MOCK_IDENTITY_PROVIDER: true,
    MOCK_UPLOAD_PROVIDER: true,
    PAYMENT_PROVIDER: "paystack",
    LOGISTICS_PROVIDER: "kwik",
    PROVIDER_CERTIFICATION_ENVIRONMENT: "production-lagos-1",
    META_CREDENTIAL_VERSION: "meta-2026-07-a",
    PAYMENT_CREDENTIAL_VERSION: "paystack-2026-07-a",
    LOGISTICS_CREDENTIAL_VERSION: "kwik-2026-07-a",
    UPLOAD_CREDENTIAL_VERSION: "minio-2026-07-a",
    IDENTITY_CREDENTIAL_VERSION: "dojah-2026-07-a",
    META_GRAPH_API_VERSION: "v25.0",
    META_APP_SECRET: "meta-app-secret",
    META_WHATSAPP_ACCESS_TOKEN: "meta-access-token",
    META_WHATSAPP_PHONE_NUMBER_ID: "phone-number-id",
    META_WHATSAPP_TEST_RECIPIENT_PHONE: "+2348111111111",
    META_COMMERCE_CATALOG_ID: "catalog-id",
    PAYSTACK_SECRET_KEY: "sk_live_supersecret",
    DOJAH_APP_ID: "dojah-app-id",
    DOJAH_PRIVATE_KEY: "dojah-private-key",
    MINIO_ENDPOINT: "https://minio.neo.example",
    MINIO_ACCESS_KEY: "minio-access-key",
    MINIO_SECRET_KEY: "minio-secret-key",
    MINIO_BUCKET: "neo-private",
  };
}

function logisticsFixture(): ProviderCanaryLogisticsFixture {
  return {
    live: true,
    environment: "production-lagos-1",
    provider: "kwik",
    label: "Designated Lagos canary route",
    pickup: {
      id: "pickup-canary",
      recipientName: "Canary Pickup",
      phoneNumber: "+2348111111111",
      line1: "1 Canary Pickup Road",
      city: "Ikeja",
      state: "Lagos",
      country: "NG",
      latitude: 6.6018,
      longitude: 3.3515,
    },
    delivery: {
      id: "delivery-canary",
      recipientName: "Canary Delivery",
      phoneNumber: "+2348222222222",
      line1: "2 Canary Delivery Road",
      city: "Yaba",
      state: "Lagos",
      country: "NG",
      latitude: 6.5158,
      longitude: 3.3707,
    },
    totalValue: 10_000,
    weightKg: 0.5,
  };
}

async function successfulProbe(input: { credential: "current" | "invalid"; timeoutMs: number }): Promise<unknown> {
  if (input.credential === "invalid") throw namedError("CredentialRejectedError");
  if (input.timeoutMs === 1) throw namedError("TimeoutError");
  return { accountIdPresent: true, accessToken: "sk_live_supersecret", authorization: "Bearer secret" };
}

function clock(): () => Date {
  let time = Date.parse("2026-07-15T10:00:00.000Z");
  return () => {
    const value = new Date(time);
    time += 1_000;
    return value;
  };
}

function namedError(name: string): Error {
  const error = new Error("provider detail must not persist");
  error.name = name;
  return error;
}

function fakeWhatsAppProvider(sendMessage: WhatsAppProvider["sendMessage"]): WhatsAppProvider {
  return {
    name: "meta",
    verifyWebhookSignature: () => true,
    parseInboundWebhook: () => ({ eventId: "event", providerMessageId: "message", fromPhoneNumber: "+2348111111111", messageType: "text", rawPayload: {} }),
    sendMessage,
  };
}

function fakePaymentProvider(overrides: Partial<PaymentProvider>): PaymentProvider {
  return {
    name: "paystack",
    async initiatePayment() { return { providerReference: "payment", method: "payment_link", status: "pending" }; },
    parseWebhook() { return { eventId: "event", providerReference: "payment", status: "confirmed", rawPayload: {} }; },
    ...overrides,
  };
}

function check(evidence: Awaited<ReturnType<typeof runProviderCanary>>, name: string) {
  const result = evidence.checks.find((candidate) => candidate.name === name);
  assert.ok(result, `Missing ${name} evidence.`);
  return result;
}
