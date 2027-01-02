import "./support/block-network";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import { runPhysicalAndroidQualification } from "../scripts/physical-android-whatsapp-device-e2e";
import { openTestDatabase } from "../src/shared/db";
import {
  databaseTargetSha256,
  RELEASE_QUALIFICATION_EVIDENCE_VERSION,
  RELEASE_QUALIFICATION_RUNNER_VERSION,
  ReleaseQualificationError,
  canonicalReleaseQualificationJson,
  parseReleaseQualificationEvidence,
  parseReleaseQualificationProviderTargetsJson,
  sha256ReleaseQualificationValue,
  signManualStagingDiagnostic,
  signReleaseQualificationEvidence,
  verifyReleaseQualificationEvidence,
  type ReleaseQualificationEvidence,
  type ReleaseQualificationPayload,
  type ReleaseQualificationTarget,
} from "../src/shared/release-qualification";

const keyPair = generateKeyPairSync("ed25519");
const otherKeyPair = generateKeyPairSync("ed25519");
const privateKey = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const otherPrivateKey = otherKeyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const otherPublicKey = otherKeyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
const keyId = "staging-release-qualification-2026-07";
const qualificationRunId = "019fa68b-dd1c-7ea0-ac72-907cd4b9d527";
const verificationTime = new Date("2026-07-28T10:05:00.000Z");
const notBefore = new Date("2026-07-28T09:59:00.000Z");

test("accepts one fresh signed artifact for the exact independently trusted target", () => {
  const evidence = evidenceFixture();
  const accepted = verify(evidence);

  assert.equal(accepted.version, RELEASE_QUALIFICATION_EVIDENCE_VERSION);
  assert.equal(accepted.payload.qualificationRunId, qualificationRunId);
  assert.deepEqual(
    accepted.payload.target.providerTargets.map((target) => target.capability),
    ["identity", "logistics", "meta_catalogue", "object_storage", "payment", "payout", "refund", "whatsapp"],
  );
});

test("canonical signing is stable across input provider-target ordering and supports protected base64 keys", () => {
  const payload = payloadFixture();
  payload.target.providerTargets.reverse();
  const encodedPrivateKey = `base64:${Buffer.from(privateKey).toString("base64")}`;
  const encodedPublicKey = `base64:${Buffer.from(publicKey).toString("base64")}`;
  const evidence = signReleaseQualificationEvidence(payload, { privateKey: encodedPrivateKey, keyId });

  assert.doesNotThrow(() => verifyReleaseQualificationEvidence(evidence, {
    qualificationRunId,
    target: targetFixture(),
    publicKey: encodedPublicKey,
    keyId,
    notBefore,
    now: verificationTime,
  }));
});

test("rejects unsigned, unknown-field, and incomplete envelopes before promotion", () => {
  const evidence = evidenceFixture();
  const unsigned = clone(evidence) as Partial<ReleaseQualificationEvidence>;
  delete unsigned.signature;
  assertError(() => parseReleaseQualificationEvidence(unsigned), "invalid_schema");

  const topLevelUnknown = { ...clone(evidence), artifactUrl: "https://attacker.example/evidence.json" };
  assertError(() => parseReleaseQualificationEvidence(topLevelUnknown), "invalid_schema");

  const wrongVersion = { ...clone(evidence), version: "neo-whatsapp-staging-e2e-v1" };
  assertError(() => parseReleaseQualificationEvidence(wrongVersion), "invalid_schema");

  const wrongAlgorithm = { ...clone(evidence), algorithm: "none" };
  assertError(() => parseReleaseQualificationEvidence(wrongAlgorithm), "invalid_schema");

  const nestedUnknown = clone(evidence) as ReleaseQualificationEvidence & {
    payload: ReleaseQualificationPayload & { target: ReleaseQualificationTarget & { mutableTag?: string } };
  };
  nestedUnknown.payload.target.mutableTag = "latest";
  assertError(() => parseReleaseQualificationEvidence(nestedUnknown), "invalid_schema");

  const assertionUnknown = clone(evidence) as ReleaseQualificationEvidence & {
    payload: ReleaseQualificationPayload & { assertions: ReleaseQualificationPayload["assertions"] & { waived?: boolean } };
  };
  assertionUnknown.payload.assertions.waived = true;
  assertError(() => parseReleaseQualificationEvidence(assertionUnknown), "invalid_schema");
});

test("rejects forged content, an unpinned key, and a mismatched key ID", () => {
  const forged = clone(evidenceFixture());
  forged.payload.target.release = "neo-app@forged";
  assertError(() => verify(forged), "invalid_signature");

  const attackerEvidence = signReleaseQualificationEvidence(payloadFixture(), { privateKey: otherPrivateKey, keyId });
  assertError(() => verify(attackerEvidence), "invalid_signature");

  const evidence = evidenceFixture();
  assertError(() => verifyReleaseQualificationEvidence(evidence, {
    qualificationRunId,
    target: targetFixture(),
    publicKey: otherPublicKey,
    keyId,
    notBefore,
    now: verificationTime,
  }), "invalid_signature");
  assertError(() => verifyReleaseQualificationEvidence(evidence, {
    qualificationRunId,
    target: targetFixture(),
    publicKey,
    keyId: "different-pinned-key",
    notBefore,
    now: verificationTime,
  }), "invalid_signature");
});

test("rejects replayed, expired, future-dated, and internally inconsistent evidence", () => {
  assertError(() => verifyReleaseQualificationEvidence(evidenceFixture(), {
    qualificationRunId: "019fa68b-dd1c-7ea0-ac72-907cd4b9d528",
    target: targetFixture(),
    publicKey,
    keyId,
    notBefore,
    now: verificationTime,
  }), "replayed_evidence");

  assertError(() => verifyReleaseQualificationEvidence(evidenceFixture(), {
    qualificationRunId,
    target: targetFixture(),
    publicKey,
    keyId,
    notBefore,
    now: new Date("2026-07-29T10:01:01.000Z"),
  }), "expired_evidence");

  const futurePayload = payloadFixture();
  futurePayload.startedAt = "2026-07-28T10:11:00.000Z";
  futurePayload.completedAt = "2026-07-28T10:12:00.000Z";
  const futureEvidence = signReleaseQualificationEvidence(futurePayload, { privateKey, keyId });
  assertError(() => verify(futureEvidence), "future_evidence");

  assertError(() => verifyReleaseQualificationEvidence(evidenceFixture(), {
    qualificationRunId,
    target: targetFixture(),
    publicKey,
    keyId,
    notBefore: new Date("2026-07-28T10:00:01.000Z"),
    now: verificationTime,
  }), "replayed_evidence");

  const inconsistent = payloadFixture();
  inconsistent.durationMs = 1;
  assertError(() => signReleaseQualificationEvidence(inconsistent, { privateKey, keyId }), "invalid_schema");

  const expiredPreview = payloadFixture();
  expiredPreview.assertions.meta.previewExpiresAt = expiredPreview.completedAt;
  assertError(() => signReleaseQualificationEvidence(expiredPreview, { privateKey, keyId }), "invalid_schema");
});

test("rejects every changed release target dimension even when the artifact has a valid trusted signature", async (t) => {
  const changes: Array<[string, (target: ReleaseQualificationTarget) => void]> = [
    ["release", (target) => { target.release = "neo-app@different"; }],
    ["commit", (target) => { target.commitSha = "c".repeat(40); }],
    ["image", (target) => { target.imageDigest = `sha256:${"d".repeat(64)}`; }],
    ["endpoint", (target) => { target.endpointOrigin = "https://other-staging.withneo.app"; }],
    ["database", (target) => { target.databaseTargetSha256 = "e".repeat(64); }],
    ["provider environment", (target) => { target.providerEnvironment = "staging-lagos-2"; }],
    ["Meta WABA", (target) => { target.meta.wabaIdSha256 = "1".repeat(64); }],
    ["Meta phone", (target) => { target.meta.phoneNumberIdSha256 = "2".repeat(64); }],
    ["Meta Flow", (target) => { target.meta.flowIdSha256 = "3".repeat(64); }],
    ["Flow asset", (target) => { target.meta.flowAssetSha256 = "4".repeat(64); }],
    ["provider", (target) => { target.providerTargets[0]!.provider = "other-provider"; }],
    ["adapter version", (target) => { target.providerTargets[1]!.adapterVersion = "adapter-v99"; }],
    ["credential version", (target) => { target.providerTargets[2]!.credentialVersion = "credential-v99"; }],
    ["callback", (target) => { target.providerTargets[3]!.callbackUrl = "https://other-staging.withneo.app/callback"; }],
    ["runner source", (target) => { target.runner.sourceSha256 = "5".repeat(64); }],
    ["CI repository", (target) => { target.ci.repository = "other/neo-app"; }],
    ["CI workflow", (target) => { target.ci.workflow = "Untrusted workflow"; }],
    ["CI run", (target) => { target.ci.runId = "9002"; }],
    ["CI attempt", (target) => { target.ci.runAttempt = 2; }],
    ["CI job", (target) => { target.ci.job = "other-job"; }],
    ["CI ref", (target) => { target.ci.ref = "refs/heads/other"; }],
  ];

  for (const [label, change] of changes) {
    await t.test(label, () => {
      const payload = payloadFixture();
      change(payload.target);
      const validForWrongTarget = signReleaseQualificationEvidence(payload, { privateKey, keyId });
      assertError(() => verify(validForWrongTarget), "target_mismatch");
    });
  }
});

test("rejects partial success and weakened zero-money assertions", () => {
  const cases: Array<(payload: ReleaseQualificationPayload) => void> = [
    (payload) => { (payload as unknown as { outcome: string }).outcome = "failed"; },
    (payload) => { payload.assertions.endpoint.health = false as true; },
    (payload) => { payload.assertions.meta.validationErrors = 1 as 0; },
    (payload) => { payload.assertions.meta.remoteAssetMatchesCandidate = false as true; },
    (payload) => { payload.assertions.journey.steps = []; },
    (payload) => { payload.assertions.journey.steps[0]!.status = 500; },
    (payload) => { payload.assertions.journey.matchCount = 0; },
    (payload) => {
      (payload.assertions.journey as unknown as { expectedButtons: string[] }).expectedButtons =
        ["Edit Checkout", "Pay Now", "Cancel"];
    },
    (payload) => { payload.assertions.journey.exactlyOneReply = false as true; },
    (payload) => { payload.assertions.safeguards.realMoneyEnabled = true as false; },
    (payload) => { payload.assertions.safeguards.after.orders = 1; },
    (payload) => { payload.assertions.safeguards.after.carts = 0; },
    (payload) => { payload.assertions.safeguards.after.inventoryReservations = 1; },
    (payload) => {
      (payload.target.runner as unknown as { version: string }).version = "neo-whatsapp-staging-runner-v1";
    },
  ];

  for (const weaken of cases) {
    const payload = payloadFixture();
    weaken(payload);
    assertError(() => signReleaseQualificationEvidence(payload, { privateKey, keyId }), "invalid_schema");
  }
});

test("requires one exact, unique provider target for every qualified capability", () => {
  const target = targetFixture();
  target.providerTargets.pop();
  assertError(() => signReleaseQualificationEvidence(payloadFixture(target), { privateKey, keyId }), "invalid_schema");

  const duplicate = targetFixture();
  duplicate.providerTargets[1] = clone(duplicate.providerTargets[0]!);
  assertError(() => signReleaseQualificationEvidence(payloadFixture(duplicate), { privateKey, keyId }), "invalid_schema");

  assertError(() => parseReleaseQualificationProviderTargetsJson(JSON.stringify([
    ...targetFixture().providerTargets,
    { ...targetFixture().providerTargets[0], unexpected: true },
  ])), "invalid_schema");
});

test("canonical JSON is deterministic and rejects non-JSON values", () => {
  assert.equal(canonicalReleaseQualificationJson({ z: 1, a: { y: true, x: null } }), '{"a":{"x":null,"y":true},"z":1}');
  assertError(() => canonicalReleaseQualificationJson(undefined), "invalid_schema");
});

function verify(evidence: unknown): ReleaseQualificationEvidence {
  return verifyReleaseQualificationEvidence(evidence, {
    qualificationRunId,
    target: targetFixture(),
    publicKey,
    keyId,
    notBefore,
    now: verificationTime,
  });
}

function evidenceFixture(): ReleaseQualificationEvidence {
  return signReleaseQualificationEvidence(payloadFixture(), { privateKey, keyId });
}

function payloadFixture(target = targetFixture()): ReleaseQualificationPayload {
  const before = {
    carts: 10,
    orders: 20,
    payments: 20,
    pendingActions: 5,
    shipmentQuotes: 8,
    shipments: 12,
    inventoryReservations: 2,
  };
  return {
    outcome: "passed",
    qualificationRunId,
    startedAt: "2026-07-28T10:00:00.000Z",
    completedAt: "2026-07-28T10:01:00.000Z",
    durationMs: 60_000,
    target,
    assertions: {
      endpoint: {
        health: true,
        readiness: true,
        webhookVerification: true,
        encryptedPing: true,
      },
      meta: {
        flowName: "Neo staging buyer checkout",
        flowStatus: "PUBLISHED",
        flowHealth: "AVAILABLE",
        validationErrors: 0,
        previewAvailable: true,
        previewExpiresAt: "2026-07-28T11:01:00.000Z",
        remoteAssetMatchesCandidate: true,
      },
      journey: {
        querySha256: digest("specific staging trainer"),
        flowSessionIdSha256: digest("flow-session"),
        startScreen: "FILTERS",
        matchCount: 3,
        sellerCount: 2,
        steps: [
          {
            action: "ping",
            status: 200,
            durationMs: 25,
            responseDataKeys: ["status"],
          },
          {
            action: "INIT",
            responseScreen: "FILTERS",
            status: 200,
            durationMs: 80,
            responseDataKeys: ["categories", "query"],
          },
          {
            action: "data_exchange",
            requestScreen: "PAYMENT",
            responseScreen: "REVIEW",
            status: 200,
            durationMs: 95,
            responseDataKeys: ["summary"],
          },
        ],
        reviewReached: true,
        quoteProvider: target.providerTargets.find((target) => target.capability === "logistics")!.provider,
        completionWebhookAccepted: true,
        inboxEventIdSha256: digest("inbox-event"),
        exactlyOneReply: true,
        replyBodySha256: digest("reply-body"),
        providerMessageIdSha256: digest("provider-message"),
        expectedButtons: ["Pay Now", "Edit Checkout", "Cancel"],
        quietPeriodMs: 10_000,
      },
      safeguards: {
        productionHostsRejected: true,
        productionMetaTargetsRejected: true,
        dedicatedClosedBetaRecipient: true,
        realMoneyEnabled: false,
        payoutTransfersEnabled: false,
        paymentRefundsEnabled: false,
        noOrderCreated: true,
        noPaymentCreated: true,
        noShipmentCreated: true,
        noInventoryReserved: true,
        before,
        after: {
          ...before,
          carts: before.carts + 1,
          pendingActions: before.pendingActions + 1,
        },
      },
    },
  };
}

function targetFixture(): ReleaseQualificationTarget {
  const callback = (capability: string) => `https://staging-api.withneo.app/webhooks/${capability}`;
  return {
    release: "neo-app@0.1.0-aaaaaaaa",
    commitSha: "a".repeat(40),
    imageDigest: `sha256:${"b".repeat(64)}`,
    endpointOrigin: "https://staging-api.withneo.app",
    databaseTargetSha256: digest("staging-database-target"),
    providerEnvironment: "staging-lagos-1",
    runtimeEnvironment: "staging",
    sharedWabaAcknowledged: false,
    meta: {
      wabaIdSha256: digest("waba-id"),
      phoneNumberIdSha256: digest("phone-id"),
      flowIdSha256: digest("flow-id"),
      flowAssetSha256: digest("flow-asset"),
    },
    providerTargets: [
      { capability: "whatsapp", provider: "meta", adapterVersion: "meta-v25.0", credentialVersion: "meta-staging-2026-07", callbackUrl: callback("whatsapp") },
      { capability: "meta_catalogue", provider: "meta", adapterVersion: "meta-commerce-v25.0", credentialVersion: "meta-staging-2026-07", callbackUrl: null },
      { capability: "payment", provider: "paystack", adapterVersion: "paystack-v1", credentialVersion: "paystack-test-2026-07", callbackUrl: callback("paystack") },
      { capability: "refund", provider: "disabled", adapterVersion: "paystack-v1", credentialVersion: "paystack-test-2026-07", callbackUrl: callback("paystack") },
      { capability: "logistics", provider: "kwik", adapterVersion: "kwik-v1", credentialVersion: "kwik-staging-2026-07", callbackUrl: callback("logistics") },
      { capability: "object_storage", provider: "minio", adapterVersion: "minio-s3-v1", credentialVersion: "minio-staging-2026-07", callbackUrl: null },
      { capability: "identity", provider: "dojah", adapterVersion: "dojah-v1", credentialVersion: "dojah-staging-2026-07", callbackUrl: null },
      { capability: "payout", provider: "disabled", adapterVersion: "paystack-transfer-v1", credentialVersion: "paystack-test-2026-07", callbackUrl: callback("payout") },
    ],
    runner: {
      version: RELEASE_QUALIFICATION_RUNNER_VERSION,
      sourceSha256: digest("runner-source"),
    },
    ci: {
      provider: "github-actions",
      repository: "shopwithneo/neo-app",
      workflow: "Staging release qualification",
      runId: "9001",
      runAttempt: 1,
      job: "qualify-staging",
      ref: "refs/heads/main",
    },
  };
}

function digest(value: string): string {
  return sha256ReleaseQualificationValue(value);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function assertError(action: () => unknown, code: ReleaseQualificationError["code"]): void {
  assert.throws(action, (error: unknown) =>
    error instanceof ReleaseQualificationError && error.code === code,
  `Expected ReleaseQualificationError(${code}).`);
}

test("qualification refuses a completed superseded reply or a reply to the wrong tester", async () => {
  const { assertQualificationAcceptedReply } = await import("../src/shared/release-qualification");
  const tester = "+2348000000001";
  const accepted = { provider: "meta", provider_reference: "wamid.synthetic", canonical_payload_json: JSON.stringify({ message: { toPhoneNumber: tester } }) };
  assert.doesNotThrow(() => assertQualificationAcceptedReply(accepted, tester));
  assert.throws(() => assertQualificationAcceptedReply({ ...accepted, provider_reference: "superseded:command-1" }, tester), /Meta-accepted/);
  assert.throws(() => assertQualificationAcceptedReply({ ...accepted, provider_reference: "outbox:command-1" }, tester), /Meta-accepted/);
  assert.throws(() => assertQualificationAcceptedReply(accepted, "+2348000000002"), /approved tester/);
});

test("manual staging qualification evidence cannot authorize promotion", () => {
  const target = targetFixture();
  const logistics = target.providerTargets.find((item) => item.capability === "logistics")!;
  logistics.provider = "manual";
  const diagnostic = signManualStagingDiagnostic({
    target, qualificationRunId, completedAt: verificationTime.toISOString(),
    inboxEventIdSha256: digest("synthetic-signed-receipt"), providerMessageIdSha256: digest("wamid.synthetic"),
  }, { privateKey, keyId });
  assert.equal(diagnostic.payload.promotionEligible, false);
  assert.ok(diagnostic.payload.unproved.includes("checkout_completion"));
  assert.throws(() => parseReleaseQualificationEvidence(diagnostic), /Unsupported release qualification evidence version/);
  const mislabeled = signReleaseQualificationEvidence(payloadFixture(target), { privateKey, keyId });
  assert.throws(() => verifyReleaseQualificationEvidence(mislabeled, {
    target, publicKey, keyId, qualificationRunId, notBefore, now: verificationTime,
  }), /certified logistics endpoint/);
});

test("the Android runner checks the signed database and Meta phone before opening only the verified chat", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "neo-staging-android-fixture-"));
  const db = openTestDatabase();
  try {
    const databaseUrl = new URL(process.env.NEO_TEST_POSTGRES_URL!);
    const { schema } = (await db.queryOne<{ schema: string }>("SELECT current_schema() AS schema"))!;
    databaseUrl.searchParams.set("options", `-c search_path=${schema}`);
    await db.execute(`CREATE TABLE orders (id text); CREATE TABLE payments (id text);
      CREATE TABLE shipments (id text); CREATE TABLE inventory_ledger (type text)`);
    const target = targetFixture();
    target.databaseTargetSha256 = await databaseTargetSha256(db, databaseUrl.href);
    target.meta = { ...target.meta, wabaIdSha256: digest("10002"), phoneNumberIdSha256: digest("20002"), flowIdSha256: digest("30002") };
    const stagingEvidencePath = join(scratch, "staging-evidence.json");
    const now = Date.now();
    const basePayload = payloadFixture(target);
    basePayload.startedAt = new Date(now - 5_000).toISOString();
    basePayload.completedAt = new Date(now - 4_000).toISOString();
    basePayload.durationMs = 1_000;
    basePayload.assertions.meta.previewExpiresAt = new Date(now + 60_000).toISOString();
    async function signFixture(databaseTarget: string) {
      await writeFile(stagingEvidencePath, JSON.stringify(signReleaseQualificationEvidence({
        ...basePayload, target: { ...target, databaseTargetSha256: databaseTarget },
      }, { privateKey, keyId })));
    }

    const adbPath = join(scratch, "fixture-adb");
    const adbCallsPath = join(scratch, "adb-calls.txt");
    await writeFile(adbCallsPath, "");
    await writeFile(adbPath, `#!/bin/sh
echo called >> "${adbCallsPath}"
shift 2
case "$*" in
  get-state) echo device ;;
  get-serialno) echo fixture-serial ;;
  get-devpath) echo usb:fixture ;;
  "shell getprop ro.hardware") echo fixture-hardware ;;
  "shell getprop ro.product.manufacturer") echo Fixture ;;
  "shell getprop ro.product.model") echo FixtureModel ;;
  "shell getprop ro.build.version.release") echo 17 ;;
  "shell pm path com.whatsapp") echo package:fixture.apk ;;
  "shell dumpsys package com.whatsapp") echo 'versionName=1.2.3' ;;
  "shell settings get global zen_mode") echo 1 ;;
esac
`, { mode: 0o700 });

    const phone = "+2348000000002";
    const tester = "+2348000000001";
    const runtime = {
      APP_ENV: "staging", APP_URL: target.endpointOrigin, DATABASE_URL: databaseUrl.href,
      AUTH_SESSION_SECRET: "synthetic-android-session-fixture",
      MOCK_WHATSAPP_PROVIDER: "true", MOCK_AI_PROVIDER: "true", MOCK_PAYMENT_PROVIDER: "true", MOCK_LOGISTICS_PROVIDER: "true",
      MOCK_IDENTITY_PROVIDER: "true", MOCK_NIN_PROVIDER: "true", MOCK_UPLOAD_PROVIDER: "true",
      PROVIDER_CERTIFICATION_ENVIRONMENT: target.providerEnvironment,
      PRODUCTION_FORBIDDEN_HOSTS: "api.withneo.app", PRODUCTION_FORBIDDEN_DB_HOSTS: "db.production.example.test",
      PRODUCTION_FORBIDDEN_WABA_IDS: "10001", PRODUCTION_FORBIDDEN_PHONE_NUMBER_IDS: "20001",
      STAGING_ALLOWED_RECIPIENT_PHONES: tester,
      META_WHATSAPP_BUSINESS_ACCOUNT_ID: "10002", META_WHATSAPP_PHONE_NUMBER_ID: "20002", META_WHATSAPP_BUYER_CHECKOUT_FLOW_ID: "30002",
      META_WHATSAPP_TEST_RECIPIENT_PHONE: tester, META_WHATSAPP_ACCESS_TOKEN: "synthetic-android-graph-token",
      WHATSAPP_E2E_ATTESTATION_KEY_ID: keyId, WHATSAPP_E2E_ATTESTATION_PUBLIC_KEY: publicKey, STAGING_QUALIFICATION_RUN_ID: target.ci.runId,
      WHATSAPP_DEVICE_E2E_BASE_URL: target.endpointOrigin, WHATSAPP_DEVICE_E2E_NEO_PHONE: phone,
      WHATSAPP_DEVICE_E2E_QUALIFICATION_RUN_ID: qualificationRunId,
      WHATSAPP_DEVICE_E2E_EXPECTED_RELEASE: target.release, WHATSAPP_DEVICE_E2E_EXPECTED_COMMIT_SHA: target.commitSha,
      WHATSAPP_DEVICE_E2E_EXPECTED_IMAGE_DIGEST: target.imageDigest, WHATSAPP_DEVICE_E2E_STAGING_EVIDENCE_PATH: stagingEvidencePath,
      WHATSAPP_DEVICE_E2E_ATTESTATION_PRIVATE_KEY: privateKey, WHATSAPP_DEVICE_E2E_ATTESTATION_KEY_ID: keyId,
      WHATSAPP_DEVICE_E2E_EVIDENCE_PATH: join(scratch, "device-evidence.json"),
      ANDROID_DEVICE_ADB_PATH: adbPath, ANDROID_DEVICE_SERIAL: "fixture-serial", ANDROID_DEVICE_MANUFACTURER: "Fixture",
      ANDROID_DEVICE_NAME: "FixtureModel", ANDROID_DEVICE_OS_VERSION: "17", ANDROID_DEVICE_SIM_PHONE: tester,
      ANDROID_DEVICE_SIM_OWNERSHIP_CONFIRMED: "true", ANDROID_DEVICE_OWNER_APPROVED: "true", ANDROID_DEVICE_PERSONAL_DATA_PROTECTED: "true",
      ANDROID_DEVICE_WHATSAPP_APP_PACKAGE: "com.whatsapp", ANDROID_DEVICE_WHATSAPP_APP_ACTIVITY: "fixture.Activity",
      ANDROID_DEVICE_WHATSAPP_APP_VERSION: "1.2.3",
    };
    const requests: string[] = [];
    const openedChatUrls: string[] = [];
    let serverDatabase = target.databaseTargetSha256;
    let serverCertification = target.providerEnvironment;
    let graphPhone: Record<string, unknown> = { id: "20002", display_phone_number: "+2348000000003" };
    t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.origin === target.endpointOrigin && url.pathname === "/health") return Response.json({
        ok: true, appEnv: "staging", applicationRelease: target.release, applicationImageDigest: target.imageDigest, mockProvidersEnabled: false,
      });
      if (url.origin === target.endpointOrigin && url.pathname === "/health/providers") return Response.json({
        databaseTargetSha256: serverDatabase, certificationEnvironment: serverCertification,
      });
      if (url.origin === target.endpointOrigin && url.pathname === "/ready") return Response.json({ ok: true });
      if (url.host === "graph.facebook.com" && url.pathname === "/v25.0/20002") return Response.json(graphPhone);
      assert.equal(url.origin, "http://127.0.0.1:4723");
      switch (url.pathname) {
        case "/wd/hub/session": return Response.json({ value: { sessionId: "fixture-session" } });
        case "/wd/hub/session/fixture-session/execute/sync":
          openedChatUrls.push(JSON.parse(String(init?.body)).args[0].url);
          return Response.json({ value: null });
        case "/wd/hub/session/fixture-session/element": return Response.json({ value: { ELEMENT: "fixture-entry" } });
        case "/wd/hub/session/fixture-session/source": return Response.json({ value: "<fixture-control-stops-before-scenario />" });
        case "/wd/hub/session/fixture-session":
          assert.equal(init?.method, "DELETE");
          return Response.json({ value: null });
        default: throw new Error("Unexpected Android fixture request.");
      }
    });

    await signFixture("0".repeat(64));
    await assert.rejects(runPhysicalAndroidQualification(runtime, target.commitSha), /database does not match the signed staging target/);
    assert.equal(requests.length, 0);
    await signFixture(target.databaseTargetSha256);
    serverDatabase = "0".repeat(64);
    await assert.rejects(runPhysicalAndroidQualification(runtime, target.commitSha), /serving deployment does not match/);
    serverDatabase = target.databaseTargetSha256;
    serverCertification = "staging-unexpected";
    await assert.rejects(runPhysicalAndroidQualification(runtime, target.commitSha), /serving deployment does not match/);
    serverCertification = target.providerEnvironment;
    assert.equal(requests.some((request) => request.includes("/v25.0/")), false);
    await assert.rejects(runPhysicalAndroidQualification(runtime, target.commitSha), /chat number does not match/);
    graphPhone = { id: "20002" };
    await assert.rejects(runPhysicalAndroidQualification(runtime, target.commitSha), /did not return the verified staging phone/);
    graphPhone = { id: "20001", display_phone_number: phone };
    await assert.rejects(runPhysicalAndroidQualification(runtime, target.commitSha), /did not return the verified staging phone/);
    assert.equal(await readFile(adbCallsPath, "utf8"), "");
    assert.equal(requests.some((request) => request.includes("session")), false);
    assert.deepEqual(openedChatUrls, []);

    graphPhone = { id: "20002", display_phone_number: "+234 800 000 0002" };
    await assert.rejects(runPhysicalAndroidQualification(runtime, target.commitSha), /not controlling the configured official WhatsApp package/);
    assert.deepEqual(openedChatUrls, ["whatsapp://send?phone=2348000000002"]);
    assert.equal(requests.filter((request) => request === "POST /wd/hub/session").length, 1);
    assert.equal(requests.filter((request) => request === "DELETE /wd/hub/session/fixture-session").length, 1);
    assert.equal(requests.some((request) => /\/(?:value|click)$/.test(request)), false);
  } finally {
    await db.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
