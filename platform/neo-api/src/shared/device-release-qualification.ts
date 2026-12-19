import { normalizeNigerianWhatsAppPhone } from "./phone";
import {
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

import {
  canonicalReleaseQualificationJson,
  sha256ReleaseQualificationValue,
  type ReleaseQualificationCiTarget,
} from "./release-qualification";

export const DEVICE_RELEASE_EVIDENCE_VERSION = "neo-whatsapp-device-e2e-v2" as const;
export const DEVICE_RELEASE_RUNNER_VERSION = "neo-whatsapp-physical-android-runner-v1" as const;
export const DEVICE_RELEASE_SIGNATURE_ALGORITHM = "Ed25519" as const;
export const DEVICE_RELEASE_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
export const DEVICE_RELEASE_MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;
export const DEVICE_RELEASE_REQUIRED_COVERAGE = [
  "buyer",
  "seller",
  "flow",
  "pidgin",
  "unclear_grammar",
  "non_commerce",
] as const;

export type DeviceReleaseCoverage = (typeof DEVICE_RELEASE_REQUIRED_COVERAGE)[number];

export type DeviceReleaseTarget = {
  release: string;
  commitSha: string;
  imageDigest: string;
  endpointOrigin: string;
  stagingQualificationEvidenceSha256: string;
  flowAssetSha256: string;
  scenariosSha256: string;
  runner: {
    version: typeof DEVICE_RELEASE_RUNNER_VERSION;
    sourceSha256: string;
  };
  ci: ReleaseQualificationCiTarget;
};

export type DeviceReleaseScenarioEvidence = {
  id: string;
  coverage: DeviceReleaseCoverage[];
  stepCount: number;
  screenshotSha256: string[];
  transcriptSha256: string;
  passed: true;
};

export type DeviceReleasePayload = {
  outcome: "passed";
  qualificationRunId: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  target: DeviceReleaseTarget;
  physicalAndroid: {
    sessionIdSha256: string;
    deviceSerialSha256: string;
    usbPathSha256: string;
    manufacturer: string;
    deviceName: string;
    osVersion: string;
    realHardware: true;
    ownerApprovedDevice: true;
    usbConnected: true;
    simPhoneSha256: string;
    simOwnershipConfirmed: true;
    appPackage: "com.whatsapp" | "com.whatsapp.w4b";
    appVersion: string;
    appStatePreserved: true;
    accountAuthenticated: true;
    personalDataProtected: true;
    sessionStatus: "passed";
  };
  assertions: {
    stagingHttpsOnly: true;
    dedicatedStagingConversation: true;
    officialWhatsAppClient: true;
    noGenericError: true;
    noOrderCreated: true;
    noPaymentCreated: true;
    noShipmentCreated: true;
    noInventoryReserved: true;
    scenarios: DeviceReleaseScenarioEvidence[];
  };
};

export type DeviceReleaseEvidence = {
  version: typeof DEVICE_RELEASE_EVIDENCE_VERSION;
  algorithm: typeof DEVICE_RELEASE_SIGNATURE_ALGORITHM;
  keyId: string;
  payload: DeviceReleasePayload;
  signature: string;
};

export type DeviceReleaseExpectation = {
  qualificationRunId: string;
  target: DeviceReleaseTarget;
  publicKey: string;
  keyId: string;
  notBefore: Date;
  now?: Date;
  maximumAgeMs?: number;
};

export class DeviceReleaseQualificationError extends Error {
  constructor(
    public readonly code:
      | "invalid_schema"
      | "invalid_signature"
      | "target_mismatch"
      | "replayed_evidence"
      | "expired_evidence"
      | "future_evidence",
    message: string,
  ) {
    super(message);
    this.name = "DeviceReleaseQualificationError";
  }
}

export function normalizeDeviceReleaseTarget(value: DeviceReleaseTarget): DeviceReleaseTarget {
  return parseTarget(value, "target");
}

export function signDeviceReleaseEvidence(
  payloadInput: DeviceReleasePayload,
  input: { privateKey: string; keyId: string },
): DeviceReleaseEvidence {
  const payload = parsePayload(payloadInput, "payload");
  const keyId = safeIdentifier(input.keyId, "keyId", 120);
  const unsigned = {
    version: DEVICE_RELEASE_EVIDENCE_VERSION,
    algorithm: DEVICE_RELEASE_SIGNATURE_ALGORITHM,
    keyId,
    payload,
  } as const;
  const signature = sign(
    null,
    Buffer.from(canonicalReleaseQualificationJson(unsigned)),
    ed25519PrivateKey(input.privateKey),
  ).toString("base64url");
  return { ...unsigned, signature };
}

export function parseDeviceReleaseEvidence(value: unknown): DeviceReleaseEvidence {
  const evidence = exactRecord(value, "evidence", ["version", "algorithm", "keyId", "payload", "signature"]);
  if (evidence.version !== DEVICE_RELEASE_EVIDENCE_VERSION) throw schemaError("Unsupported device evidence version.");
  if (evidence.algorithm !== DEVICE_RELEASE_SIGNATURE_ALGORITHM) throw schemaError("Device evidence must use Ed25519.");
  const keyId = safeIdentifier(stringValue(evidence.keyId, "evidence.keyId"), "evidence.keyId", 120);
  const signature = stringValue(evidence.signature, "evidence.signature");
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) throw schemaError("Device evidence signature is invalid.");
  return {
    version: DEVICE_RELEASE_EVIDENCE_VERSION,
    algorithm: DEVICE_RELEASE_SIGNATURE_ALGORITHM,
    keyId,
    payload: parsePayload(evidence.payload, "evidence.payload"),
    signature,
  };
}

export function verifyDeviceReleaseEvidence(
  value: unknown,
  expectation: DeviceReleaseExpectation,
): DeviceReleaseEvidence {
  const evidence = parseDeviceReleaseEvidence(value);
  const expectedTarget = normalizeDeviceReleaseTarget(expectation.target);
  const expectedKeyId = safeIdentifier(expectation.keyId, "expected keyId", 120);
  if (evidence.keyId !== expectedKeyId) {
    throw new DeviceReleaseQualificationError("invalid_signature", "Device evidence was signed by an unpinned key.");
  }
  const { signature, ...unsigned } = evidence;
  if (!verify(
    null,
    Buffer.from(canonicalReleaseQualificationJson(unsigned)),
    ed25519PublicKey(expectation.publicKey),
    Buffer.from(signature, "base64url"),
  )) {
    throw new DeviceReleaseQualificationError("invalid_signature", "Device evidence signature is invalid.");
  }
  if (evidence.payload.qualificationRunId !== expectation.qualificationRunId) {
    throw new DeviceReleaseQualificationError("replayed_evidence", "Device evidence belongs to another qualification run.");
  }
  if (canonicalReleaseQualificationJson(evidence.payload.target)
    !== canonicalReleaseQualificationJson(expectedTarget)) {
    throw new DeviceReleaseQualificationError("target_mismatch", "Device evidence does not match the protected candidate.");
  }

  const now = (expectation.now ?? new Date()).getTime();
  const notBefore = expectation.notBefore.getTime();
  const maximumAgeMs = expectation.maximumAgeMs ?? DEVICE_RELEASE_MAX_AGE_MS;
  if (!Number.isFinite(now) || !Number.isFinite(notBefore) || notBefore > now
    || !Number.isFinite(maximumAgeMs) || maximumAgeMs <= 0) {
    throw schemaError("Device evidence verification time is invalid.");
  }
  const startedAt = Date.parse(evidence.payload.startedAt);
  const completedAt = Date.parse(evidence.payload.completedAt);
  if (startedAt < notBefore) {
    throw new DeviceReleaseQualificationError("replayed_evidence", "Device evidence predates the protected window.");
  }
  if (startedAt > now + DEVICE_RELEASE_MAX_FUTURE_SKEW_MS
    || completedAt > now + DEVICE_RELEASE_MAX_FUTURE_SKEW_MS) {
    throw new DeviceReleaseQualificationError("future_evidence", "Device evidence is dated in the future.");
  }
  if (now - completedAt > maximumAgeMs) {
    throw new DeviceReleaseQualificationError("expired_evidence", "Device evidence is older than the promotion window.");
  }
  return evidence;
}

function parsePayload(value: unknown, label: string): DeviceReleasePayload {
  const payload = exactRecord(value, label, [
    "outcome", "qualificationRunId", "startedAt", "completedAt", "durationMs", "target", "physicalAndroid", "assertions",
  ]);
  if (payload.outcome !== "passed") throw schemaError(`${label}.outcome must be passed.`);
  const startedAt = timestamp(payload.startedAt, `${label}.startedAt`);
  const completedAt = timestamp(payload.completedAt, `${label}.completedAt`);
  const durationMs = nonNegativeInteger(payload.durationMs, `${label}.durationMs`);
  if (Date.parse(completedAt) - Date.parse(startedAt) !== durationMs) {
    throw schemaError(`${label}.durationMs does not match its timestamps.`);
  }
  return {
    outcome: "passed",
    qualificationRunId: uuid(payload.qualificationRunId, `${label}.qualificationRunId`),
    startedAt,
    completedAt,
    durationMs,
    target: parseTarget(payload.target, `${label}.target`),
    physicalAndroid: parsePhysicalAndroid(payload.physicalAndroid, `${label}.physicalAndroid`),
    assertions: parseAssertions(payload.assertions, `${label}.assertions`),
  };
}

function parseTarget(value: unknown, label: string): DeviceReleaseTarget {
  const target = exactRecord(value, label, [
    "release", "commitSha", "imageDigest", "endpointOrigin", "stagingQualificationEvidenceSha256",
    "flowAssetSha256", "scenariosSha256", "runner", "ci",
  ]);
  const runner = exactRecord(target.runner, `${label}.runner`, ["version", "sourceSha256"]);
  if (runner.version !== DEVICE_RELEASE_RUNNER_VERSION) throw schemaError(`${label}.runner.version is unsupported.`);
  const ci = exactRecord(target.ci, `${label}.ci`, ["provider", "repository", "workflow", "runId", "runAttempt", "job", "ref"]);
  if (ci.provider !== "github-actions") throw schemaError(`${label}.ci.provider must be github-actions.`);
  return {
    release: safeIdentifier(stringValue(target.release, `${label}.release`), `${label}.release`, 120, true),
    commitSha: commitSha(target.commitSha, `${label}.commitSha`),
    imageDigest: imageDigest(target.imageDigest, `${label}.imageDigest`),
    endpointOrigin: stagingOrigin(target.endpointOrigin, `${label}.endpointOrigin`),
    stagingQualificationEvidenceSha256: sha256(target.stagingQualificationEvidenceSha256, `${label}.stagingQualificationEvidenceSha256`),
    flowAssetSha256: sha256(target.flowAssetSha256, `${label}.flowAssetSha256`),
    scenariosSha256: sha256(target.scenariosSha256, `${label}.scenariosSha256`),
    runner: {
      version: DEVICE_RELEASE_RUNNER_VERSION,
      sourceSha256: sha256(runner.sourceSha256, `${label}.runner.sourceSha256`),
    },
    ci: {
      provider: "github-actions",
      repository: safeIdentifier(stringValue(ci.repository, `${label}.ci.repository`), `${label}.ci.repository`, 200, true),
      workflow: safeText(ci.workflow, `${label}.ci.workflow`, 200),
      runId: digits(ci.runId, `${label}.ci.runId`),
      runAttempt: positiveInteger(ci.runAttempt, `${label}.ci.runAttempt`),
      job: safeIdentifier(stringValue(ci.job, `${label}.ci.job`), `${label}.ci.job`, 120, true),
      ref: safeIdentifier(stringValue(ci.ref, `${label}.ci.ref`), `${label}.ci.ref`, 300, true),
    },
  };
}

function parsePhysicalAndroid(value: unknown, label: string): DeviceReleasePayload["physicalAndroid"] {
  const device = exactRecord(value, label, [
    "sessionIdSha256", "deviceSerialSha256", "usbPathSha256", "manufacturer", "deviceName", "osVersion",
    "realHardware", "ownerApprovedDevice", "usbConnected", "simPhoneSha256", "simOwnershipConfirmed",
    "appPackage", "appVersion", "appStatePreserved", "accountAuthenticated", "personalDataProtected", "sessionStatus",
  ]);
  for (const field of [
    "realHardware", "ownerApprovedDevice", "usbConnected", "simOwnershipConfirmed", "appStatePreserved",
    "accountAuthenticated", "personalDataProtected",
  ] as const) {
    if (device[field] !== true) throw schemaError(`${label}.${field} must be true.`);
  }
  if (device.appPackage !== "com.whatsapp" && device.appPackage !== "com.whatsapp.w4b") {
    throw schemaError(`${label}.appPackage must be an official WhatsApp package.`);
  }
  if (device.sessionStatus !== "passed") throw schemaError(`${label}.sessionStatus must be passed.`);
  return {
    sessionIdSha256: sha256(device.sessionIdSha256, `${label}.sessionIdSha256`),
    deviceSerialSha256: sha256(device.deviceSerialSha256, `${label}.deviceSerialSha256`),
    usbPathSha256: sha256(device.usbPathSha256, `${label}.usbPathSha256`),
    manufacturer: safeText(device.manufacturer, `${label}.manufacturer`, 120),
    deviceName: safeText(device.deviceName, `${label}.deviceName`, 120),
    osVersion: safeIdentifier(stringValue(device.osVersion, `${label}.osVersion`), `${label}.osVersion`, 40, true),
    realHardware: true,
    ownerApprovedDevice: true,
    usbConnected: true,
    simPhoneSha256: sha256(device.simPhoneSha256, `${label}.simPhoneSha256`),
    simOwnershipConfirmed: true,
    appPackage: device.appPackage,
    appVersion: safeIdentifier(stringValue(device.appVersion, `${label}.appVersion`), `${label}.appVersion`, 80, true),
    appStatePreserved: true,
    accountAuthenticated: true,
    personalDataProtected: true,
    sessionStatus: "passed",
  };
}

function parseAssertions(value: unknown, label: string): DeviceReleasePayload["assertions"] {
  const assertions = exactRecord(value, label, [
    "stagingHttpsOnly", "dedicatedStagingConversation", "officialWhatsAppClient", "noGenericError",
    "noOrderCreated", "noPaymentCreated", "noShipmentCreated", "noInventoryReserved", "scenarios",
  ]);
  for (const field of [
    "stagingHttpsOnly", "dedicatedStagingConversation", "officialWhatsAppClient", "noGenericError",
    "noOrderCreated", "noPaymentCreated", "noShipmentCreated", "noInventoryReserved",
  ] as const) {
    if (assertions[field] !== true) throw schemaError(`${label}.${field} must be true.`);
  }
  if (!Array.isArray(assertions.scenarios) || assertions.scenarios.length === 0) {
    throw schemaError(`${label}.scenarios must be a non-empty array.`);
  }
  const scenarios = assertions.scenarios.map((scenario, index) => parseScenario(scenario, `${label}.scenarios[${index}]`));
  const ids = scenarios.map((scenario) => scenario.id);
  if (new Set(ids).size !== ids.length) throw schemaError(`${label}.scenarios contains duplicate IDs.`);
  const coverage = new Set(scenarios.flatMap((scenario) => scenario.coverage));
  for (const requirement of DEVICE_RELEASE_REQUIRED_COVERAGE) {
    if (!coverage.has(requirement)) throw schemaError(`${label}.scenarios is missing ${requirement} coverage.`);
  }
  return {
    stagingHttpsOnly: true,
    dedicatedStagingConversation: true,
    officialWhatsAppClient: true,
    noGenericError: true,
    noOrderCreated: true,
    noPaymentCreated: true,
    noShipmentCreated: true,
    noInventoryReserved: true,
    scenarios,
  };
}

function parseScenario(value: unknown, label: string): DeviceReleaseScenarioEvidence {
  const scenario = exactRecord(value, label, ["id", "coverage", "stepCount", "screenshotSha256", "transcriptSha256", "passed"]);
  if (scenario.passed !== true) throw schemaError(`${label}.passed must be true.`);
  if (!Array.isArray(scenario.coverage) || scenario.coverage.length === 0) throw schemaError(`${label}.coverage must be non-empty.`);
  const coverage = scenario.coverage.map((item, index) => {
    if (!DEVICE_RELEASE_REQUIRED_COVERAGE.includes(item as DeviceReleaseCoverage)) {
      throw schemaError(`${label}.coverage[${index}] is unsupported.`);
    }
    return item as DeviceReleaseCoverage;
  });
  if (new Set(coverage).size !== coverage.length) throw schemaError(`${label}.coverage contains duplicates.`);
  if (!Array.isArray(scenario.screenshotSha256) || scenario.screenshotSha256.length === 0) {
    throw schemaError(`${label}.screenshotSha256 must be non-empty.`);
  }
  return {
    id: safeIdentifier(stringValue(scenario.id, `${label}.id`), `${label}.id`, 120),
    coverage: [...coverage].sort(),
    stepCount: positiveInteger(scenario.stepCount, `${label}.stepCount`),
    screenshotSha256: scenario.screenshotSha256.map((item, index) => sha256(item, `${label}.screenshotSha256[${index}]`)),
    transcriptSha256: sha256(scenario.transcriptSha256, `${label}.transcriptSha256`),
    passed: true,
  };
}

function exactRecord(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw schemaError(`${label} must be an object.`);
  const record = value as Record<string, unknown>;
  const allowed = new Set(keys);
  const unknown = Object.keys(record).filter((key) => !allowed.has(key));
  const missing = keys.filter((key) => !Object.hasOwn(record, key));
  if (unknown.length > 0) throw schemaError(`${label} contains unknown fields: ${unknown.sort().join(", ")}.`);
  if (missing.length > 0) throw schemaError(`${label} is missing fields: ${missing.join(", ")}.`);
  return record;
}

function schemaError(message: string): DeviceReleaseQualificationError {
  return new DeviceReleaseQualificationError("invalid_schema", message);
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw schemaError(`${label} must be a non-empty string.`);
  return value.trim();
}

function safeText(value: unknown, label: string, maxLength: number): string {
  const text = stringValue(value, label);
  if (text.length > maxLength || /[\u0000-\u001F\u007F]/.test(text)) throw schemaError(`${label} is invalid.`);
  return text;
}

function safeIdentifier(value: string, label: string, maxLength: number, allowAtPlus = false): string {
  const pattern = allowAtPlus ? /^[A-Za-z0-9][A-Za-z0-9@._:/+-]*$/ : /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
  if (!value || value.length > maxLength || !pattern.test(value)) throw schemaError(`${label} is not a safe identifier.`);
  return value;
}

function sha256(value: unknown, label: string): string {
  const hash = stringValue(value, label).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw schemaError(`${label} must be a SHA-256 digest.`);
  return hash;
}

function commitSha(value: unknown, label: string): string {
  const sha = stringValue(value, label).toLowerCase();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw schemaError(`${label} must be a full Git SHA.`);
  return sha;
}

function imageDigest(value: unknown, label: string): string {
  const digest = stringValue(value, label).toLowerCase();
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw schemaError(`${label} must be an immutable image digest.`);
  return digest;
}

function stagingOrigin(value: unknown, label: string): string {
  const url = new URL(stringValue(value, label));
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash
    || !/(?:^|[.-])(?:staging|stage|preprod|sandbox|test)(?:[.-]|$)/i.test(url.hostname)) {
    throw schemaError(`${label} must be an explicit staging HTTPS origin.`);
  }
  return url.origin;
}

function uuid(value: unknown, label: string): string {
  const id = stringValue(value, label).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throw schemaError(`${label} must be a UUID.`);
  }
  return id;
}

function timestamp(value: unknown, label: string): string {
  const raw = stringValue(value, label);
  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== raw) throw schemaError(`${label} must be a canonical ISO timestamp.`);
  return raw;
}

function digits(value: unknown, label: string): string {
  const result = stringValue(value, label);
  if (!/^[1-9][0-9]*$/.test(result)) throw schemaError(`${label} must be a positive decimal integer string.`);
  return result;
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw schemaError(`${label} must be a positive integer.`);
  return Number(value);
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw schemaError(`${label} must be a non-negative integer.`);
  return Number(value);
}

function ed25519PrivateKey(value: string): KeyObject {
  try {
    const key = createPrivateKey(normalizePem(value));
    if (key.asymmetricKeyType !== "ed25519") throw new Error("wrong key type");
    return key;
  } catch {
    throw schemaError("Device evidence private key must be Ed25519.");
  }
}

function ed25519PublicKey(value: string): KeyObject {
  try {
    const key = createPublicKey(normalizePem(value));
    if (key.asymmetricKeyType !== "ed25519") throw new Error("wrong key type");
    return key;
  } catch {
    throw schemaError("Device evidence public key must be Ed25519.");
  }
}

function normalizePem(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("missing key");
  return trimmed.startsWith("base64:")
    ? Buffer.from(trimmed.slice("base64:".length), "base64").toString("utf8")
    : trimmed.replaceAll("\\n", "\n");
}

export function hashDeviceReleaseValue(value: string | Buffer): string {
  return sha256ReleaseQualificationValue(value);
}

export async function verifyStagingDeviceChat(
  phoneNumberId: string,
  dialablePhone: string,
  readPhone: (id: string) => Promise<{ id?: unknown; display_phone_number?: unknown }>,
): Promise<string> {
  const record = await readPhone(phoneNumberId);
  if (record.id !== phoneNumberId || typeof record.display_phone_number !== "string") {
    throw new Error("Meta did not return the verified staging phone.");
  }
  const canonical = normalizeNigerianWhatsAppPhone(record.display_phone_number);
  if (canonical !== normalizeNigerianWhatsAppPhone(dialablePhone)) {
    throw new Error("The configured chat number does not match the verified staging phone.");
  }
  return canonical;
}
