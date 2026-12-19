import type { AppDatabase } from "./db";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

export const RELEASE_QUALIFICATION_EVIDENCE_VERSION = "neo-whatsapp-staging-e2e-v2" as const;
export const RELEASE_QUALIFICATION_RUNNER_VERSION = "neo-whatsapp-staging-runner-v2" as const;
export const RELEASE_QUALIFICATION_SIGNATURE_ALGORITHM = "Ed25519" as const;
export const RELEASE_QUALIFICATION_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
export const RELEASE_QUALIFICATION_MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;
export const RELEASE_QUALIFICATION_PROVIDER_CAPABILITIES = [
  "identity",
  "logistics",
  "meta_catalogue",
  "object_storage",
  "payment",
  "payout",
  "refund",
  "whatsapp",
] as const;

export type ReleaseQualificationProviderTarget = {
  capability: string;
  provider: string;
  adapterVersion: string;
  credentialVersion: string;
  callbackUrl: string | null;
};

export type ReleaseQualificationCiTarget = {
  provider: "github-actions";
  repository: string;
  workflow: string;
  runId: string;
  runAttempt: number;
  job: string;
  ref: string;
};

export type ReleaseQualificationTarget = {
  release: string;
  commitSha: string;
  imageDigest: string;
  endpointOrigin: string;
  databaseTargetSha256: string;
  providerEnvironment: string;
  runtimeEnvironment: "staging";
  sharedWabaAcknowledged: boolean;
  meta: {
    wabaIdSha256: string;
    phoneNumberIdSha256: string;
    flowIdSha256: string;
    flowAssetSha256: string;
  };
  providerTargets: ReleaseQualificationProviderTarget[];
  runner: {
    version: typeof RELEASE_QUALIFICATION_RUNNER_VERSION;
    sourceSha256: string;
  };
  ci: ReleaseQualificationCiTarget;
};

export type ReleaseQualificationStepEvidence = {
  action: string;
  requestScreen?: string;
  responseScreen?: string;
  status: number;
  durationMs: number;
  responseDataKeys: string[];
};

export type ReleaseQualificationCommerceCounts = {
  carts: number;
  orders: number;
  payments: number;
  pendingActions: number;
  shipmentQuotes: number;
  shipments: number;
  inventoryReservations: number;
};

export type ReleaseQualificationPayload = {
  outcome: "passed";
  qualificationRunId: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  target: ReleaseQualificationTarget;
  assertions: {
    endpoint: {
      health: true;
      readiness: true;
      webhookVerification: true;
      encryptedPing: true;
    };
    meta: {
      flowName: string;
      flowStatus: "DRAFT" | "PUBLISHED";
      flowHealth: string;
      validationErrors: 0;
      previewAvailable: true;
      previewExpiresAt: string;
      remoteAssetMatchesCandidate: true;
    };
    journey: {
      querySha256: string;
      flowSessionIdSha256: string;
      startScreen: string;
      matchCount: number;
      sellerCount: number;
      steps: ReleaseQualificationStepEvidence[];
      reviewReached: true;
      quoteProvider: string;
      completionWebhookAccepted: true;
      inboxEventIdSha256: string;
      exactlyOneReply: true;
      replyBodySha256: string;
      providerMessageIdSha256: string;
      expectedButtons: ["Pay Now", "Edit Checkout", "Cancel"];
      quietPeriodMs: number;
    };
    safeguards: {
      productionHostsRejected: true;
      productionMetaTargetsRejected: true;
      dedicatedClosedBetaRecipient: true;
      realMoneyEnabled: false;
      payoutTransfersEnabled: false;
      paymentRefundsEnabled: false;
      noOrderCreated: true;
      noPaymentCreated: true;
      noShipmentCreated: true;
      noInventoryReserved: true;
      before: ReleaseQualificationCommerceCounts;
      after: ReleaseQualificationCommerceCounts;
    };
  };
};

export type ReleaseQualificationEvidence = {
  version: typeof RELEASE_QUALIFICATION_EVIDENCE_VERSION;
  algorithm: typeof RELEASE_QUALIFICATION_SIGNATURE_ALGORITHM;
  keyId: string;
  payload: ReleaseQualificationPayload;
  signature: string;
};

export type ReleaseQualificationExpectation = {
  qualificationRunId: string;
  target: ReleaseQualificationTarget;
  publicKey: string;
  keyId: string;
  notBefore: Date;
  now?: Date;
  maximumAgeMs?: number;
};

export class ReleaseQualificationError extends Error {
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
    this.name = "ReleaseQualificationError";
  }
}

export function sha256ReleaseQualificationValue(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function sha256ReleaseQualificationJson(value: unknown): string {
  return sha256ReleaseQualificationValue(canonicalReleaseQualificationJson(value));
}

export async function databaseTargetSha256(db: AppDatabase, databaseUrl: string): Promise<string> {
  const identity = await db.queryOne<{ database_name: string; schema_name: string }>(
    "SELECT current_database() AS database_name, current_schema() AS schema_name",
  );
  if (!identity?.database_name || !identity.schema_name) {
    throw new ReleaseQualificationError("target_mismatch", "The staging database identity could not be resolved.");
  }
  const url = new URL(databaseUrl);
  return sha256ReleaseQualificationJson({
    hostname: url.hostname.toLowerCase(),
    port: url.port || "5432",
    database: identity.database_name,
    schema: identity.schema_name,
  });
}

export function canonicalReleaseQualificationJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalReleaseQualificationJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalReleaseQualificationJson(child)}`).join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new ReleaseQualificationError("invalid_schema", "Release qualification values must be JSON serializable.");
  return encoded;
}

export function normalizeReleaseQualificationTarget(input: ReleaseQualificationTarget): ReleaseQualificationTarget {
  const target = parseTarget(input, "target");
  target.providerTargets.sort((left, right) => left.capability.localeCompare(right.capability));
  const capabilities = new Set<string>();
  for (const providerTarget of target.providerTargets) {
    if (capabilities.has(providerTarget.capability)) {
      throw schemaError(`target.providerTargets contains duplicate capability ${providerTarget.capability}.`);
    }
    capabilities.add(providerTarget.capability);
  }
  return target;
}

export function parseReleaseQualificationProviderTargetsJson(value: string): ReleaseQualificationProviderTarget[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw schemaError("Provider targets must be valid JSON.");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw schemaError("Provider targets must be a non-empty array.");
  const targets = parsed.map((item, index) => parseProviderTarget(item, `providerTargets[${index}]`));
  const capabilities = new Set<string>();
  for (const target of targets) {
    if (capabilities.has(target.capability)) throw schemaError(`Provider targets contain duplicate capability ${target.capability}.`);
    capabilities.add(target.capability);
  }
  return targets.sort((left, right) => left.capability.localeCompare(right.capability));
}

export function signReleaseQualificationEvidence(
  payloadInput: ReleaseQualificationPayload,
  input: { privateKey: string; keyId: string },
): ReleaseQualificationEvidence {
  const payload = parsePayload(payloadInput, "payload");
  const keyId = safeIdentifier(input.keyId, "keyId", 120);
  const unsigned = {
    version: RELEASE_QUALIFICATION_EVIDENCE_VERSION,
    algorithm: RELEASE_QUALIFICATION_SIGNATURE_ALGORITHM,
    keyId,
    payload,
  } as const;
  return signQualificationDocument(unsigned, input.privateKey);
}

function signQualificationDocument<T extends object>(document: T, privateKey: string): T & { signature: string } {
  const signature = sign(null, Buffer.from(canonicalReleaseQualificationJson(document)), ed25519PrivateKey(privateKey)).toString("base64url");
  return { ...document, signature };
}

export function signManualStagingDiagnostic(payload: {
  target: ReleaseQualificationTarget;
  qualificationRunId: string;
  completedAt: string;
  inboxEventIdSha256: string;
  providerMessageIdSha256: string;
}, input: { privateKey: string; keyId: string }) {
  return signQualificationDocument({
    version: "neo-whatsapp-staging-manual-diagnostic-v1",
    algorithm: RELEASE_QUALIFICATION_SIGNATURE_ALGORITHM,
    keyId: safeIdentifier(input.keyId, "keyId", 120),
    payload: { ...payload, logisticsMode: "manual", observed: ["signed_receipt", "one_meta_accepted_reply", "encrypted_ping", "zero_commerce_writes"],
      unproved: ["quote", "review", "checkout_completion", "checkout_reply", "cart", "pending_action"], promotionEligible: false },
  }, input.privateKey);
}

export function assertQualificationAcceptedReply(command: {
  provider: string; provider_reference: string | null; canonical_payload_json: string;
}, approvedPhone: string): string {
  const reference = command.provider_reference;
  if (command.provider !== "meta" || !reference || !/^wamid\.\S+$/.test(reference)) {
    throw new Error("The qualification reply has no Meta-accepted message reference.");
  }
  const payload = JSON.parse(command.canonical_payload_json) as { message?: { toPhoneNumber?: string } };
  if (!payload.message?.toPhoneNumber || payload.message.toPhoneNumber.replace(/\D/g, "") !== approvedPhone.replace(/\D/g, "")) {
    throw new Error("The qualification reply did not target the approved tester.");
  }
  return reference;
}

export function parseReleaseQualificationEvidence(value: unknown): ReleaseQualificationEvidence {
  const evidence = exactRecord(value, "evidence", ["version", "algorithm", "keyId", "payload", "signature"]);
  if (evidence.version !== RELEASE_QUALIFICATION_EVIDENCE_VERSION) throw schemaError("Unsupported release qualification evidence version.");
  if (evidence.algorithm !== RELEASE_QUALIFICATION_SIGNATURE_ALGORITHM) throw schemaError("Release qualification evidence must use Ed25519.");
  const keyId = safeIdentifier(stringValue(evidence.keyId, "evidence.keyId"), "evidence.keyId", 120);
  const signature = stringValue(evidence.signature, "evidence.signature");
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) throw schemaError("Release qualification signature is not a valid Ed25519 base64url signature.");
  return {
    version: RELEASE_QUALIFICATION_EVIDENCE_VERSION,
    algorithm: RELEASE_QUALIFICATION_SIGNATURE_ALGORITHM,
    keyId,
    payload: parsePayload(evidence.payload, "evidence.payload"),
    signature,
  };
}

export function verifyReleaseQualificationEvidence(
  value: unknown,
  expectationInput: ReleaseQualificationExpectation,
): ReleaseQualificationEvidence {
  const evidence = parseReleaseQualificationEvidence(value);
  const expectedTarget = normalizeReleaseQualificationTarget(expectationInput.target);
  const expectedKeyId = safeIdentifier(expectationInput.keyId, "expected keyId", 120);
  if (evidence.keyId !== expectedKeyId) {
    throw new ReleaseQualificationError("invalid_signature", "Release qualification evidence was signed by an unpinned key.");
  }

  const { signature, ...unsigned } = evidence;
  const signatureBytes = Buffer.from(signature, "base64url");
  if (!verify(
    null,
    Buffer.from(canonicalReleaseQualificationJson(unsigned)),
    ed25519PublicKey(expectationInput.publicKey),
    signatureBytes,
  )) {
    throw new ReleaseQualificationError("invalid_signature", "Release qualification evidence signature is invalid.");
  }

  if (evidence.payload.qualificationRunId !== expectationInput.qualificationRunId) {
    throw new ReleaseQualificationError("replayed_evidence", "Release qualification evidence belongs to a different qualification run.");
  }
  if (canonicalReleaseQualificationJson(evidence.payload.target) !== canonicalReleaseQualificationJson(expectedTarget)) {
    throw new ReleaseQualificationError("target_mismatch", "Release qualification evidence does not match the independently trusted promotion target.");
  }
  if (evidence.payload.target.providerTargets.some((target) => target.capability === "logistics"
    && !["kwik", "sendbox"].includes(target.provider))) {
    throw new ReleaseQualificationError("target_mismatch", "Promotion requires evidence for the certified logistics endpoint.");
  }

  const now = (expectationInput.now ?? new Date()).getTime();
  const notBefore = expectationInput.notBefore instanceof Date ? expectationInput.notBefore.getTime() : Number.NaN;
  const maximumAgeMs = expectationInput.maximumAgeMs ?? RELEASE_QUALIFICATION_MAX_AGE_MS;
  if (!Number.isFinite(now) || !Number.isFinite(notBefore) || notBefore > now
    || !Number.isFinite(maximumAgeMs) || maximumAgeMs <= 0) {
    throw schemaError("Release qualification verification time is invalid.");
  }
  const startedAt = Date.parse(evidence.payload.startedAt);
  const completedAt = Date.parse(evidence.payload.completedAt);
  if (startedAt < notBefore) {
    throw new ReleaseQualificationError("replayed_evidence", "Release qualification evidence predates the trusted qualification window.");
  }
  if (startedAt > now + RELEASE_QUALIFICATION_MAX_FUTURE_SKEW_MS || completedAt > now + RELEASE_QUALIFICATION_MAX_FUTURE_SKEW_MS) {
    throw new ReleaseQualificationError("future_evidence", "Release qualification evidence is dated in the future.");
  }
  if (now - completedAt > maximumAgeMs) {
    throw new ReleaseQualificationError("expired_evidence", "Release qualification evidence is older than the allowed promotion window.");
  }
  return evidence;
}

function parsePayload(value: unknown, label: string): ReleaseQualificationPayload {
  const payload = exactRecord(value, label, [
    "outcome",
    "qualificationRunId",
    "startedAt",
    "completedAt",
    "durationMs",
    "target",
    "assertions",
  ]);
  if (payload.outcome !== "passed") throw schemaError(`${label}.outcome must be passed.`);
  const qualificationRunId = uuidValue(payload.qualificationRunId, `${label}.qualificationRunId`);
  const startedAt = timestampValue(payload.startedAt, `${label}.startedAt`);
  const completedAt = timestampValue(payload.completedAt, `${label}.completedAt`);
  const durationMs = nonNegativeInteger(payload.durationMs, `${label}.durationMs`);
  if (Date.parse(completedAt) < Date.parse(startedAt)) throw schemaError(`${label}.completedAt cannot precede startedAt.`);
  const observedDuration = Date.parse(completedAt) - Date.parse(startedAt);
  if (observedDuration !== durationMs) throw schemaError(`${label}.durationMs does not match its timestamps.`);
  const target = parseTarget(payload.target, `${label}.target`);
  const assertions = parseAssertions(payload.assertions, `${label}.assertions`);
  if (assertions.journey.quoteProvider !== target.providerTargets.find(({ capability }) => capability === "logistics")?.provider) {
    throw schemaError(`${label}.assertions.journey.quoteProvider must match the logistics target.`);
  }
  if (Date.parse(assertions.meta.previewExpiresAt) <= Date.parse(completedAt)) {
    throw schemaError(`${label}.assertions.meta.previewExpiresAt must be after completedAt.`);
  }
  return {
    outcome: "passed",
    qualificationRunId,
    startedAt,
    completedAt,
    durationMs,
    target,
    assertions,
  };
}

function parseTarget(value: unknown, label: string): ReleaseQualificationTarget {
  const target = exactRecord(value, label, [
    "release",
    "commitSha",
    "imageDigest",
    "endpointOrigin",
    "databaseTargetSha256",
    "providerEnvironment",
    "runtimeEnvironment",
    "sharedWabaAcknowledged",
    "meta",
    "providerTargets",
    "runner",
    "ci",
  ]);
  const meta = exactRecord(target.meta, `${label}.meta`, ["wabaIdSha256", "phoneNumberIdSha256", "flowIdSha256", "flowAssetSha256"]);
  if (target.runtimeEnvironment !== "staging" || typeof target.sharedWabaAcknowledged !== "boolean") {
    throw schemaError(`${label} requires the staging runtime and shared-account acknowledgement state.`);
  }
  const runner = exactRecord(target.runner, `${label}.runner`, ["version", "sourceSha256"]);
  const ci = exactRecord(target.ci, `${label}.ci`, ["provider", "repository", "workflow", "runId", "runAttempt", "job", "ref"]);
  if (runner.version !== RELEASE_QUALIFICATION_RUNNER_VERSION) throw schemaError(`${label}.runner.version is unsupported.`);
  if (ci.provider !== "github-actions") throw schemaError(`${label}.ci.provider must be github-actions.`);
  if (!Array.isArray(target.providerTargets) || target.providerTargets.length === 0) throw schemaError(`${label}.providerTargets must be a non-empty array.`);
  return normalizeTargetWithoutRecursion({
    release: safeIdentifier(stringValue(target.release, `${label}.release`), `${label}.release`, 120, true),
    commitSha: commitShaValue(target.commitSha, `${label}.commitSha`),
    imageDigest: imageDigestValue(target.imageDigest, `${label}.imageDigest`),
    endpointOrigin: originValue(target.endpointOrigin, `${label}.endpointOrigin`),
    databaseTargetSha256: sha256Value(target.databaseTargetSha256, `${label}.databaseTargetSha256`),
    providerEnvironment: safeIdentifier(stringValue(target.providerEnvironment, `${label}.providerEnvironment`), `${label}.providerEnvironment`, 80),
    runtimeEnvironment: target.runtimeEnvironment,
    sharedWabaAcknowledged: target.sharedWabaAcknowledged,
    meta: {
      wabaIdSha256: sha256Value(meta.wabaIdSha256, `${label}.meta.wabaIdSha256`),
      phoneNumberIdSha256: sha256Value(meta.phoneNumberIdSha256, `${label}.meta.phoneNumberIdSha256`),
      flowIdSha256: sha256Value(meta.flowIdSha256, `${label}.meta.flowIdSha256`),
      flowAssetSha256: sha256Value(meta.flowAssetSha256, `${label}.meta.flowAssetSha256`),
    },
    providerTargets: target.providerTargets.map((item, index) => parseProviderTarget(item, `${label}.providerTargets[${index}]`)),
    runner: {
      version: RELEASE_QUALIFICATION_RUNNER_VERSION,
      sourceSha256: sha256Value(runner.sourceSha256, `${label}.runner.sourceSha256`),
    },
    ci: {
      provider: "github-actions",
      repository: safeIdentifier(stringValue(ci.repository, `${label}.ci.repository`), `${label}.ci.repository`, 200, true),
      workflow: safeText(ci.workflow, `${label}.ci.workflow`, 200),
      runId: digitsValue(ci.runId, `${label}.ci.runId`),
      runAttempt: positiveInteger(ci.runAttempt, `${label}.ci.runAttempt`),
      job: safeIdentifier(stringValue(ci.job, `${label}.ci.job`), `${label}.ci.job`, 120, true),
      ref: safeIdentifier(stringValue(ci.ref, `${label}.ci.ref`), `${label}.ci.ref`, 300, true),
    },
  });
}

function normalizeTargetWithoutRecursion(target: ReleaseQualificationTarget): ReleaseQualificationTarget {
  const sortedTargets = [...target.providerTargets].sort((left, right) => left.capability.localeCompare(right.capability));
  const capabilities = sortedTargets.map((providerTarget) => providerTarget.capability);
  if (new Set(capabilities).size !== capabilities.length) {
    throw schemaError("target.providerTargets contains duplicate capabilities.");
  }
  if (canonicalReleaseQualificationJson(capabilities) !== canonicalReleaseQualificationJson(RELEASE_QUALIFICATION_PROVIDER_CAPABILITIES)) {
    throw schemaError(`target.providerTargets must contain exactly: ${RELEASE_QUALIFICATION_PROVIDER_CAPABILITIES.join(", ")}.`);
  }
  return { ...target, providerTargets: sortedTargets };
}

function parseProviderTarget(value: unknown, label: string): ReleaseQualificationProviderTarget {
  const target = exactRecord(value, label, ["capability", "provider", "adapterVersion", "credentialVersion", "callbackUrl"]);
  return {
    capability: safeIdentifier(stringValue(target.capability, `${label}.capability`), `${label}.capability`, 80),
    provider: safeIdentifier(stringValue(target.provider, `${label}.provider`), `${label}.provider`, 80),
    adapterVersion: safeIdentifier(stringValue(target.adapterVersion, `${label}.adapterVersion`), `${label}.adapterVersion`, 120),
    credentialVersion: safeIdentifier(stringValue(target.credentialVersion, `${label}.credentialVersion`), `${label}.credentialVersion`, 120),
    callbackUrl: target.callbackUrl === null ? null : httpsUrlValue(target.callbackUrl, `${label}.callbackUrl`),
  };
}

function parseAssertions(value: unknown, label: string): ReleaseQualificationPayload["assertions"] {
  const assertions = exactRecord(value, label, ["endpoint", "meta", "journey", "safeguards"]);
  const endpoint = exactRecord(assertions.endpoint, `${label}.endpoint`, ["health", "readiness", "webhookVerification", "encryptedPing"]);
  trueValue(endpoint.health, `${label}.endpoint.health`);
  trueValue(endpoint.readiness, `${label}.endpoint.readiness`);
  trueValue(endpoint.webhookVerification, `${label}.endpoint.webhookVerification`);
  trueValue(endpoint.encryptedPing, `${label}.endpoint.encryptedPing`);

  const meta = exactRecord(assertions.meta, `${label}.meta`, [
    "flowName",
    "flowStatus",
    "flowHealth",
    "validationErrors",
    "previewAvailable",
    "previewExpiresAt",
    "remoteAssetMatchesCandidate",
  ]);
  const flowStatus = stringValue(meta.flowStatus, `${label}.meta.flowStatus`);
  if (flowStatus !== "DRAFT" && flowStatus !== "PUBLISHED") throw schemaError(`${label}.meta.flowStatus is unsupported.`);
  if (meta.validationErrors !== 0) throw schemaError(`${label}.meta.validationErrors must be zero.`);
  trueValue(meta.previewAvailable, `${label}.meta.previewAvailable`);
  trueValue(meta.remoteAssetMatchesCandidate, `${label}.meta.remoteAssetMatchesCandidate`);

  const journey = exactRecord(assertions.journey, `${label}.journey`, [
    "querySha256",
    "flowSessionIdSha256",
    "startScreen",
    "matchCount",
    "sellerCount",
    "steps",
    "reviewReached",
    "quoteProvider",
    "completionWebhookAccepted",
    "inboxEventIdSha256",
    "exactlyOneReply",
    "replyBodySha256",
    "providerMessageIdSha256",
    "expectedButtons",
    "quietPeriodMs",
  ]);
  if (!Array.isArray(journey.steps) || journey.steps.length === 0) throw schemaError(`${label}.journey.steps must be a non-empty array.`);
  const steps = journey.steps.map((item, index) => parseStep(item, `${label}.journey.steps[${index}]`));
  trueValue(journey.reviewReached, `${label}.journey.reviewReached`);
  trueValue(journey.completionWebhookAccepted, `${label}.journey.completionWebhookAccepted`);
  trueValue(journey.exactlyOneReply, `${label}.journey.exactlyOneReply`);
  if (!Array.isArray(journey.expectedButtons)
    || canonicalReleaseQualificationJson(journey.expectedButtons) !== canonicalReleaseQualificationJson(["Pay Now", "Edit Checkout", "Cancel"])) {
    throw schemaError(`${label}.journey.expectedButtons must be Pay Now, Edit Checkout, and Cancel.`);
  }

  const safeguards = exactRecord(assertions.safeguards, `${label}.safeguards`, [
    "productionHostsRejected",
    "productionMetaTargetsRejected",
    "dedicatedClosedBetaRecipient",
    "realMoneyEnabled",
    "payoutTransfersEnabled",
    "paymentRefundsEnabled",
    "noOrderCreated",
    "noPaymentCreated",
    "noShipmentCreated",
    "noInventoryReserved",
    "before",
    "after",
  ]);
  for (const key of [
    "productionHostsRejected",
    "productionMetaTargetsRejected",
    "dedicatedClosedBetaRecipient",
    "noOrderCreated",
    "noPaymentCreated",
    "noShipmentCreated",
    "noInventoryReserved",
  ] as const) {
    trueValue(safeguards[key], `${label}.safeguards.${key}`);
  }
  for (const key of ["realMoneyEnabled", "payoutTransfersEnabled", "paymentRefundsEnabled"] as const) {
    falseValue(safeguards[key], `${label}.safeguards.${key}`);
  }
  const before = parseCounts(safeguards.before, `${label}.safeguards.before`);
  const after = parseCounts(safeguards.after, `${label}.safeguards.after`);
  if (after.carts !== before.carts + 1 || after.pendingActions !== before.pendingActions + 1
    || after.orders !== before.orders || after.payments !== before.payments
    || after.shipments !== before.shipments || after.inventoryReservations !== before.inventoryReservations
    || after.shipmentQuotes !== before.shipmentQuotes) {
    throw schemaError(`${label}.safeguards commerce counts do not prove the bounded zero-money checkout result.`);
  }

  return {
    endpoint: { health: true, readiness: true, webhookVerification: true, encryptedPing: true },
    meta: {
      flowName: safeText(meta.flowName, `${label}.meta.flowName`, 200),
      flowStatus,
      flowHealth: safeText(meta.flowHealth, `${label}.meta.flowHealth`, 120),
      validationErrors: 0,
      previewAvailable: true,
      previewExpiresAt: timestampValue(meta.previewExpiresAt, `${label}.meta.previewExpiresAt`),
      remoteAssetMatchesCandidate: true,
    },
    journey: {
      querySha256: sha256Value(journey.querySha256, `${label}.journey.querySha256`),
      flowSessionIdSha256: sha256Value(journey.flowSessionIdSha256, `${label}.journey.flowSessionIdSha256`),
      startScreen: safeIdentifier(stringValue(journey.startScreen, `${label}.journey.startScreen`), `${label}.journey.startScreen`, 80),
      matchCount: positiveInteger(journey.matchCount, `${label}.journey.matchCount`),
      sellerCount: positiveInteger(journey.sellerCount, `${label}.journey.sellerCount`),
      steps,
      reviewReached: true,
      quoteProvider: safeIdentifier(stringValue(journey.quoteProvider, `${label}.journey.quoteProvider`), `${label}.journey.quoteProvider`, 80),
      completionWebhookAccepted: true,
      inboxEventIdSha256: sha256Value(journey.inboxEventIdSha256, `${label}.journey.inboxEventIdSha256`),
      exactlyOneReply: true,
      replyBodySha256: sha256Value(journey.replyBodySha256, `${label}.journey.replyBodySha256`),
      providerMessageIdSha256: sha256Value(journey.providerMessageIdSha256, `${label}.journey.providerMessageIdSha256`),
      expectedButtons: ["Pay Now", "Edit Checkout", "Cancel"],
      quietPeriodMs: positiveInteger(journey.quietPeriodMs, `${label}.journey.quietPeriodMs`),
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
      after,
    },
  };
}

function parseStep(value: unknown, label: string): ReleaseQualificationStepEvidence {
  const step = exactRecord(value, label, ["action", "requestScreen", "responseScreen", "status", "durationMs", "responseDataKeys"], ["requestScreen", "responseScreen"]);
  if (!Array.isArray(step.responseDataKeys) || step.responseDataKeys.some((key) => typeof key !== "string")) {
    throw schemaError(`${label}.responseDataKeys must be an array of strings.`);
  }
  if (step.status !== 200) throw schemaError(`${label}.status must be 200.`);
  return {
    action: safeIdentifier(stringValue(step.action, `${label}.action`), `${label}.action`, 80),
    ...(step.requestScreen === undefined ? {} : { requestScreen: safeIdentifier(stringValue(step.requestScreen, `${label}.requestScreen`), `${label}.requestScreen`, 80) }),
    ...(step.responseScreen === undefined ? {} : { responseScreen: safeIdentifier(stringValue(step.responseScreen, `${label}.responseScreen`), `${label}.responseScreen`, 80) }),
    status: 200,
    durationMs: nonNegativeInteger(step.durationMs, `${label}.durationMs`),
    responseDataKeys: step.responseDataKeys.map((key) => safeIdentifier(key as string, `${label}.responseDataKeys`, 120, true)).sort(),
  };
}

function parseCounts(value: unknown, label: string): ReleaseQualificationCommerceCounts {
  const counts = exactRecord(value, label, ["carts", "orders", "payments", "pendingActions", "shipmentQuotes", "shipments", "inventoryReservations"]);
  return {
    carts: nonNegativeInteger(counts.carts, `${label}.carts`),
    orders: nonNegativeInteger(counts.orders, `${label}.orders`),
    payments: nonNegativeInteger(counts.payments, `${label}.payments`),
    pendingActions: nonNegativeInteger(counts.pendingActions, `${label}.pendingActions`),
    shipmentQuotes: nonNegativeInteger(counts.shipmentQuotes, `${label}.shipmentQuotes`),
    shipments: nonNegativeInteger(counts.shipments, `${label}.shipments`),
    inventoryReservations: nonNegativeInteger(counts.inventoryReservations, `${label}.inventoryReservations`),
  };
}

function exactRecord(
  value: unknown,
  label: string,
  keys: readonly string[],
  optionalKeys: readonly string[] = [],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw schemaError(`${label} must be an object.`);
  const record = value as Record<string, unknown>;
  const allowed = new Set(keys);
  const optional = new Set(optionalKeys);
  const unknown = Object.keys(record).filter((key) => !allowed.has(key));
  if (unknown.length > 0) throw schemaError(`${label} contains unknown fields: ${unknown.sort().join(", ")}.`);
  const missing = keys.filter((key) => !optional.has(key) && !Object.hasOwn(record, key));
  if (missing.length > 0) throw schemaError(`${label} is missing fields: ${missing.join(", ")}.`);
  return record;
}

function ed25519PrivateKey(value: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(normalizePem(value));
  } catch {
    throw schemaError("Release qualification private key is invalid.");
  }
  if (key.asymmetricKeyType !== "ed25519") throw schemaError("Release qualification private key must be Ed25519.");
  return key;
}

function ed25519PublicKey(value: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPublicKey(normalizePem(value));
  } catch {
    throw schemaError("Release qualification public key is invalid.");
  }
  if (key.asymmetricKeyType !== "ed25519") throw schemaError("Release qualification public key must be Ed25519.");
  return key;
}

function normalizePem(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("missing key");
  return trimmed.startsWith("base64:")
    ? Buffer.from(trimmed.slice("base64:".length), "base64").toString("utf8")
    : trimmed.replaceAll("\\n", "\n");
}

function safeIdentifier(value: string, label: string, maxLength: number, allowAtPlus = false): string {
  const pattern = allowAtPlus ? /^[A-Za-z0-9][A-Za-z0-9@._:/+-]*$/ : /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
  if (!value || value.length > maxLength || !pattern.test(value)) throw schemaError(`${label} is not a safe non-secret identifier.`);
  return value;
}

function safeText(value: unknown, label: string, maxLength: number): string {
  const text = stringValue(value, label);
  if (text.length > maxLength || /[\u0000-\u001F\u007F]/.test(text)) throw schemaError(`${label} is invalid.`);
  return text;
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw schemaError(`${label} must be a non-empty string.`);
  return value.trim();
}

function sha256Value(value: unknown, label: string): string {
  const hash = stringValue(value, label).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw schemaError(`${label} must be a SHA-256 hex digest.`);
  return hash;
}

function commitShaValue(value: unknown, label: string): string {
  const sha = stringValue(value, label).toLowerCase();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw schemaError(`${label} must be a full Git commit SHA.`);
  return sha;
}

function imageDigestValue(value: unknown, label: string): string {
  const digest = stringValue(value, label).toLowerCase();
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw schemaError(`${label} must be an immutable sha256 image digest.`);
  return digest;
}

function uuidValue(value: unknown, label: string): string {
  const id = stringValue(value, label).toLowerCase();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw schemaError(`${label} must be a UUID.`);
  return id;
}

function timestampValue(value: unknown, label: string): string {
  const timestamp = stringValue(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) throw schemaError(`${label} must be an ISO timestamp.`);
  return new Date(timestamp).toISOString();
}

function originValue(value: unknown, label: string): string {
  const url = new URL(stringValue(value, label));
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw schemaError(`${label} must be an HTTPS origin without credentials, path, query, or fragment.`);
  }
  return url.origin;
}

function httpsUrlValue(value: unknown, label: string): string {
  const url = new URL(stringValue(value, label));
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw schemaError(`${label} must be a safe HTTPS URL.`);
  return url.toString();
}

function digitsValue(value: unknown, label: string): string {
  const digits = stringValue(value, label);
  if (!/^[1-9][0-9]{0,30}$/.test(digits)) throw schemaError(`${label} must contain decimal digits.`);
  return digits;
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw schemaError(`${label} must be a non-negative integer.`);
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  const number = nonNegativeInteger(value, label);
  if (number < 1) throw schemaError(`${label} must be positive.`);
  return number;
}

function trueValue(value: unknown, label: string): asserts value is true {
  if (value !== true) throw schemaError(`${label} must be true.`);
}

function falseValue(value: unknown, label: string): asserts value is false {
  if (value !== false) throw schemaError(`${label} must be false.`);
}

function schemaError(message: string): ReleaseQualificationError {
  return new ReleaseQualificationError("invalid_schema", message);
}
