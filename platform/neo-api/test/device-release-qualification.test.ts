import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import {
  DEVICE_RELEASE_EVIDENCE_VERSION,
  DeviceReleaseQualificationError,
  signDeviceReleaseEvidence,
  verifyDeviceReleaseEvidence,
  type DeviceReleasePayload,
  type DeviceReleaseTarget,
} from "../src/shared/device-release-qualification";

const keys = generateKeyPairSync("ed25519");
const otherKeys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const otherPublicKey = otherKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
const keyId = "physical-android-device-qualification-2026-08";
const qualificationRunId = "019fa68b-dd1c-7ea0-ac72-907cd4b9d527";

test("accepts fresh signed owner-approved physical Android evidence for the exact candidate", () => {
  const accepted = verify(evidenceFixture());
  assert.equal(accepted.version, DEVICE_RELEASE_EVIDENCE_VERSION);
  assert.equal(accepted.payload.physicalAndroid.realHardware, true);
  assert.equal(accepted.payload.physicalAndroid.ownerApprovedDevice, true);
  assert.equal(accepted.payload.physicalAndroid.appStatePreserved, true);
  assert.equal(accepted.payload.assertions.scenarios.length, 2);
});

test("rejects forged, replayed, expired, future, and wrong-key device evidence", () => {
  const forged = structuredClone(evidenceFixture());
  forged.payload.target.release = "neo-app@forged";
  assertCode(() => verify(forged), "invalid_signature");
  assertCode(() => verifyDeviceReleaseEvidence(evidenceFixture(), {
    ...expectation(),
    qualificationRunId: "019fa68b-dd1c-7ea0-ac72-907cd4b9d528",
  }), "replayed_evidence");
  assertCode(() => verifyDeviceReleaseEvidence(evidenceFixture(), {
    ...expectation(),
    now: new Date("2026-08-04T11:01:01.000Z"),
  }), "expired_evidence");
  assertCode(() => verifyDeviceReleaseEvidence(evidenceFixture(), {
    ...expectation(),
    notBefore: new Date("2026-08-03T09:00:00.000Z"),
    now: new Date("2026-08-03T09:54:59.000Z"),
  }), "future_evidence");
  assertCode(() => verifyDeviceReleaseEvidence(evidenceFixture(), {
    ...expectation(),
    publicKey: otherPublicKey,
  }), "invalid_signature");
});

test("rejects emulators, unapproved devices, unsafe capture, weakened zero-write assertions, and incomplete journey coverage", () => {
  for (const weaken of [
    (payload: DeviceReleasePayload) => { payload.physicalAndroid.realHardware = false as true; },
    (payload: DeviceReleasePayload) => { payload.physicalAndroid.ownerApprovedDevice = false as true; },
    (payload: DeviceReleasePayload) => { payload.physicalAndroid.usbConnected = false as true; },
    (payload: DeviceReleasePayload) => { payload.physicalAndroid.personalDataProtected = false as true; },
    (payload: DeviceReleasePayload) => { payload.physicalAndroid.appStatePreserved = false as true; },
    (payload: DeviceReleasePayload) => { payload.assertions.noOrderCreated = false as true; },
    (payload: DeviceReleasePayload) => { payload.assertions.noGenericError = false as true; },
    (payload: DeviceReleasePayload) => { payload.assertions.scenarios[0]!.screenshotSha256 = []; },
    (payload: DeviceReleasePayload) => {
      payload.assertions.scenarios = payload.assertions.scenarios.filter((scenario) => !scenario.coverage.includes("non_commerce"));
    },
  ]) {
    const payload = payloadFixture();
    weaken(payload);
    assertCode(() => signDeviceReleaseEvidence(payload, { privateKey, keyId }), "invalid_schema");
  }
});

test("rejects every changed candidate and CI dimension", async (t) => {
  const changes: Array<[string, (target: DeviceReleaseTarget) => void]> = [
    ["release", (target) => { target.release = "neo-app@different"; }],
    ["commit", (target) => { target.commitSha = "c".repeat(40); }],
    ["image", (target) => { target.imageDigest = `sha256:${"d".repeat(64)}`; }],
    ["endpoint", (target) => { target.endpointOrigin = "https://other-staging.withneo.app"; }],
    ["staging artifact", (target) => { target.stagingQualificationEvidenceSha256 = "e".repeat(64); }],
    ["Flow asset", (target) => { target.flowAssetSha256 = "1".repeat(64); }],
    ["scenario manifest", (target) => { target.scenariosSha256 = "2".repeat(64); }],
    ["runner", (target) => { target.runner.sourceSha256 = "3".repeat(64); }],
    ["CI run", (target) => { target.ci.runId = "9002"; }],
    ["CI attempt", (target) => { target.ci.runAttempt = 2; }],
    ["CI job", (target) => { target.ci.job = "other-job"; }],
  ];
  for (const [name, change] of changes) {
    await t.test(name, () => {
      const expected = targetFixture();
      change(expected);
      assertCode(() => verifyDeviceReleaseEvidence(evidenceFixture(), { ...expectation(), target: expected }), "target_mismatch");
    });
  }
});

function evidenceFixture() {
  return signDeviceReleaseEvidence(payloadFixture(), { privateKey, keyId });
}

function verify(value: unknown) {
  return verifyDeviceReleaseEvidence(value, expectation());
}

function expectation() {
  return {
    qualificationRunId,
    target: targetFixture(),
    publicKey,
    keyId,
    notBefore: new Date("2026-08-03T09:59:00.000Z"),
    now: new Date("2026-08-03T10:05:00.000Z"),
  };
}

function payloadFixture(): DeviceReleasePayload {
  return {
    outcome: "passed",
    qualificationRunId,
    startedAt: "2026-08-03T10:00:00.000Z",
    completedAt: "2026-08-03T10:01:00.000Z",
    durationMs: 60_000,
    target: targetFixture(),
    physicalAndroid: {
      sessionIdSha256: "4".repeat(64),
      deviceSerialSha256: "5".repeat(64),
      usbPathSha256: "6".repeat(64),
      manufacturer: "Samsung",
      deviceName: "Samsung Galaxy S24",
      osVersion: "14.0",
      realHardware: true,
      ownerApprovedDevice: true,
      usbConnected: true,
      simPhoneSha256: "7".repeat(64),
      simOwnershipConfirmed: true,
      appPackage: "com.whatsapp.w4b",
      appVersion: "2.26.29.73",
      appStatePreserved: true,
      accountAuthenticated: true,
      personalDataProtected: true,
      sessionStatus: "passed",
    },
    assertions: {
      stagingHttpsOnly: true,
      dedicatedStagingConversation: true,
      officialWhatsAppClient: true,
      noGenericError: true,
      noOrderCreated: true,
      noPaymentCreated: true,
      noShipmentCreated: true,
      noInventoryReserved: true,
      scenarios: [
        {
          id: "buyer-and-flow",
          coverage: ["buyer", "flow", "pidgin", "unclear_grammar"],
          stepCount: 3,
          screenshotSha256: ["8".repeat(64)],
          transcriptSha256: "9".repeat(64),
          passed: true,
        },
        {
          id: "seller-and-assistant",
          coverage: ["seller", "non_commerce"],
          stepCount: 2,
          screenshotSha256: ["a".repeat(64)],
          transcriptSha256: "b".repeat(64),
          passed: true,
        },
      ],
    },
  };
}

function targetFixture(): DeviceReleaseTarget {
  return {
    release: "neo-app@2026.08.03",
    commitSha: "a".repeat(40),
    imageDigest: `sha256:${"b".repeat(64)}`,
    endpointOrigin: "https://neo-staging.example.com",
    stagingQualificationEvidenceSha256: "c".repeat(64),
    flowAssetSha256: "d".repeat(64),
    scenariosSha256: "e".repeat(64),
    runner: { version: "neo-whatsapp-physical-android-runner-v1", sourceSha256: "f".repeat(64) },
    ci: {
      provider: "github-actions",
      repository: "neo/neo-app",
      workflow: "WhatsApp Physical Android Device Qualification",
      runId: "9001",
      runAttempt: 1,
      job: "qualify-whatsapp-device",
      ref: "refs/heads/main",
    },
  };
}

function assertCode(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => error instanceof DeviceReleaseQualificationError && error.code === code);
}

test("device qualification refuses a dialable number mismatching the verified Meta phone ID", async () => {
  const { verifyStagingDeviceChat } = await import("../src/shared/device-release-qualification");
  let opens = 0;
  async function openVerifiedChat(number: string, metadata: { id?: string; display_phone_number?: string }) {
    await verifyStagingDeviceChat("20002", number, async () => metadata);
    opens += 1;
  }
  await assert.rejects(openVerifiedChat("+2348000000001", { id: "20002", display_phone_number: "+234 800 000 0002" }), /staging phone/);
  await assert.rejects(openVerifiedChat("+2348000000001", { id: "20001", display_phone_number: "+234 800 000 0001" }), /staging phone/);
  await assert.rejects(openVerifiedChat("+2348000000001", { id: "20002" }), /staging phone/);
  assert.equal(opens, 0);
  await openVerifiedChat("+2348000000001", { id: "20002", display_phone_number: "+234 800 000 0001" });
  assert.equal(opens, 1);
});
