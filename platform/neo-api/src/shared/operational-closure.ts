import { createHash } from "node:crypto";

import {
  PROVIDER_CAPABILITIES,
  PROVIDER_CERTIFICATION_CHECKS,
  requiredCertificationChecks,
  type ProviderCapability,
  type ProviderCertificationCheckName,
} from "./provider-certification";

export const OPERATIONAL_CLOSURE_INPUT_VERSION = "neo-operational-closure-input-v1" as const;
export const OPERATIONAL_CLOSURE_SNAPSHOT_VERSION = "neo-operational-closure-snapshot-v1" as const;
export const OPERATIONAL_CLOSURE_MAX_DRILL_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
export const OPERATIONAL_CLOSURE_MAX_CERTIFICATION_LIFETIME_MS = 90 * 24 * 60 * 60 * 1_000;
export const OPERATIONAL_CLOSURE_MAX_DEVICE_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
export const OPERATIONAL_CLOSURE_MAX_CASE_SNAPSHOT_AGE_MS = 15 * 60 * 1_000;
export const OPERATIONAL_CLOSURE_MAX_FUTURE_SKEW_MS = 5 * 60 * 1_000;
export const OPERATIONAL_CLOSURE_CASE_SOURCES = [
  "financial-reconciliation",
  "operations-convergence",
] as const;
export const OPERATIONAL_CLOSURE_DEVICE_REQUIREMENTS = {
  whatsapp: ["buyer_checkout_flow_rendering", "whatsapp_message_delivery"],
  meta_catalogue: ["meta_product_card_rendering"],
  payment: [],
  refund: [],
  logistics: [],
  object_storage: [],
  identity: [],
  payout: [],
} as const satisfies Record<ProviderCapability, readonly string[]>;
export const OPERATIONAL_CLOSURE_DEVICE_PLATFORMS = ["android", "ios"] as const;

export type OperationalClosureTarget = {
  environment: string;
  capability: ProviderCapability;
  provider: string;
  adapterVersion: string;
  credentialVersion: string;
  callbackUrl: string | null;
};

export type OperationalClosureCertification = {
  id: string;
  target: OperationalClosureTarget;
  status: "passed" | "failed";
  startedAt: string;
  completedAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  reviewedBy: string;
  sourceReference: string;
  checks: Array<{
    name: ProviderCertificationCheckName;
    status: "passed" | "failed";
    observedAt: string;
  }>;
};

export type OperationalClosureAllowlist = {
  mode: "closed_beta";
  targetSha256: string;
  scopeSha256: string;
  approvedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  approvedBy: string;
  sourceReference: string;
};

export type OperationalClosureDeviceSubject = {
  requirement: string;
  subjectSha256: string;
};

export type OperationalClosureDeviceEvidence = {
  id: string;
  requirement: string;
  platform: (typeof OPERATIONAL_CLOSURE_DEVICE_PLATFORMS)[number];
  targetSha256: string;
  subjectSha256: string;
  status: "passed" | "failed";
  observedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  clientVersion: string;
  osVersion: string;
  deviceModelSha256: string;
  reviewedBy: string;
  sourceReference: string;
};

export type OperationalClosureCriticalCase = {
  id: string;
  source: (typeof OPERATIONAL_CLOSURE_CASE_SOURCES)[number];
  environment: string;
  capability: ProviderCapability | null;
  targetSha256: string | null;
  provider: string | null;
  severity: "critical";
  status: "open" | "acknowledged";
  lastSeenAt: string;
};

export type OperationalClosureCaseSnapshot = {
  complete: true;
  environment: string;
  observedAt: string;
  sources: Array<(typeof OPERATIONAL_CLOSURE_CASE_SOURCES)[number]>;
  sourceReference: string;
  unresolvedCriticalCases: OperationalClosureCriticalCase[];
};

export type OperationalClosureInput = {
  version: typeof OPERATIONAL_CLOSURE_INPUT_VERSION;
  environment: string;
  caseSnapshot: OperationalClosureCaseSnapshot | null;
  targets: Array<{
    enabled: boolean;
    target: OperationalClosureTarget;
    allowlist: OperationalClosureAllowlist | null;
    certification: OperationalClosureCertification | null;
    deviceSubjects: OperationalClosureDeviceSubject[];
    deviceEvidence: OperationalClosureDeviceEvidence[];
  }>;
};

export type OperationalClosureBlockerCode =
  | "no_enabled_capability"
  | "missing_capability"
  | "duplicate_capability"
  | "environment_mismatch"
  | "unsafe_enabled_provider"
  | "unversioned_credential"
  | "missing_allowlist"
  | "allowlist_target_mismatch"
  | "allowlist_expired"
  | "allowlist_revoked"
  | "allowlist_not_yet_valid"
  | "missing_certification"
  | "certification_target_mismatch"
  | "certification_failed"
  | "certification_expired"
  | "certification_revoked"
  | "certification_stale"
  | "certification_not_yet_valid"
  | "certification_invalid_time"
  | "certification_invalid_expiry"
  | "certification_duplicate_check"
  | "certification_missing_check"
  | "certification_unexpected_check"
  | "certification_failed_check"
  | "certification_stale_check"
  | "certification_check_outside_run"
  | "missing_case_snapshot"
  | "case_snapshot_environment_mismatch"
  | "case_snapshot_incomplete"
  | "case_snapshot_stale"
  | "case_snapshot_not_yet_valid"
  | "unresolved_critical_case"
  | "unexpected_device_subject"
  | "missing_device_subject"
  | "duplicate_device_subject"
  | "missing_device_evidence"
  | "duplicate_device_evidence"
  | "unexpected_device_evidence"
  | "device_target_mismatch"
  | "device_subject_mismatch"
  | "device_evidence_failed"
  | "device_evidence_expired"
  | "device_evidence_revoked"
  | "device_evidence_stale"
  | "device_evidence_not_yet_valid";

export type OperationalClosureBlocker = {
  code: OperationalClosureBlockerCode;
  detail?: string;
};

export type OperationalClosureTargetSnapshot = {
  capability: ProviderCapability;
  provider: string;
  environment: string;
  enabled: boolean;
  qualified: boolean;
  targetSha256: string;
  certificationId?: string;
  certificationExpiresAt?: string;
  allowlistExpiresAt?: string;
  deviceRequirements: string[];
  blockers: OperationalClosureBlocker[];
};

export type OperationalClosureSnapshot = {
  version: typeof OPERATIONAL_CLOSURE_SNAPSHOT_VERSION;
  evaluatedAt: string;
  environment: string;
  qualified: boolean;
  enabledCapabilityCount: number;
  qualifiedCapabilityCount: number;
  caseSnapshotObservedAt?: string;
  targets: OperationalClosureTargetSnapshot[];
  blockers: OperationalClosureBlocker[];
};

export class OperationalClosureSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationalClosureSchemaError";
  }
}

export function operationalClosureTargetSha256(target: OperationalClosureTarget): string {
  return createHash("sha256").update(canonicalJson(parseTarget(target, "target"))).digest("hex");
}

export function evaluateOperationalClosure(value: unknown, options: { now?: Date } = {}): OperationalClosureSnapshot {
  const input = parseInput(value);
  const now = (options.now ?? new Date()).getTime();
  if (!Number.isFinite(now)) throw schemaError("Operational closure evaluation time is invalid.");

  const globalBlockers: OperationalClosureBlocker[] = [];
  const enabled = input.targets.filter((entry) => entry.enabled);
  if (enabled.length === 0) globalBlockers.push({ code: "no_enabled_capability" });

  const seenCapabilities = new Set<ProviderCapability>();
  for (const entry of input.targets) {
    if (seenCapabilities.has(entry.target.capability)) {
      globalBlockers.push({ code: "duplicate_capability", detail: entry.target.capability });
    }
    seenCapabilities.add(entry.target.capability);
  }
  for (const capability of PROVIDER_CAPABILITIES) {
    if (!seenCapabilities.has(capability)) globalBlockers.push({ code: "missing_capability", detail: capability });
  }

  const caseBlockers = evaluateCaseSnapshot(input, now);
  globalBlockers.push(...caseBlockers.global);

  const evaluatedTargets = input.targets
    .map((entry) => evaluateTarget(entry, input.environment, caseBlockers.cases, now))
    .sort((left, right) => left.capability.localeCompare(right.capability));
  const targets = evaluatedTargets.map((target) => target.enabled && globalBlockers.length > 0
    ? { ...target, qualified: false, blockers: uniqueBlockers([...target.blockers, ...globalBlockers]) }
    : target);
  const qualifiedCapabilityCount = targets.filter((target) => target.enabled && target.qualified).length;
  const qualified = globalBlockers.length === 0
    && enabled.length > 0
    && qualifiedCapabilityCount === enabled.length;

  return {
    version: OPERATIONAL_CLOSURE_SNAPSHOT_VERSION,
    evaluatedAt: new Date(now).toISOString(),
    environment: input.environment,
    qualified,
    enabledCapabilityCount: enabled.length,
    qualifiedCapabilityCount,
    ...(input.caseSnapshot ? { caseSnapshotObservedAt: input.caseSnapshot.observedAt } : {}),
    targets,
    blockers: uniqueBlockers(globalBlockers),
  };
}

function evaluateTarget(
  entry: OperationalClosureInput["targets"][number],
  environment: string,
  criticalCases: OperationalClosureCriticalCase[],
  now: number,
): OperationalClosureTargetSnapshot {
  const targetSha256 = createHash("sha256").update(canonicalJson(entry.target)).digest("hex");
  const blockers: OperationalClosureBlocker[] = [];
  const requirements = [...OPERATIONAL_CLOSURE_DEVICE_REQUIREMENTS[entry.target.capability]];

  if (entry.target.environment !== environment) blockers.push({ code: "environment_mismatch" });
  if (entry.enabled && ["disabled", "manual", "mock", "mock-hosted"].includes(entry.target.provider.toLowerCase())) {
    blockers.push({ code: "unsafe_enabled_provider" });
  }
  if (entry.enabled && entry.target.credentialVersion.toLowerCase() === "unversioned") blockers.push({ code: "unversioned_credential" });

  if (entry.enabled) {
    blockers.push(...evaluateAllowlist(entry.allowlist, targetSha256, now));
    blockers.push(...evaluateCertification(entry.certification, entry.target, now));
    blockers.push(...evaluateDeviceEvidence(entry, targetSha256, requirements, now));
    for (const criticalCase of criticalCases) {
      if (criticalCase.capability === null || criticalCase.capability === entry.target.capability) {
        blockers.push({ code: "unresolved_critical_case", detail: criticalCase.source });
      }
    }
  }

  return {
    capability: entry.target.capability,
    provider: entry.target.provider,
    environment: entry.target.environment,
    enabled: entry.enabled,
    qualified: entry.enabled && blockers.length === 0,
    targetSha256,
    ...(entry.certification ? { certificationId: entry.certification.id } : {}),
    ...(entry.certification?.expiresAt ? { certificationExpiresAt: entry.certification.expiresAt } : {}),
    ...(entry.allowlist ? { allowlistExpiresAt: entry.allowlist.expiresAt } : {}),
    deviceRequirements: requirements,
    blockers: uniqueBlockers(blockers),
  };
}

function evaluateAllowlist(
  allowlist: OperationalClosureAllowlist | null,
  targetSha256: string,
  now: number,
): OperationalClosureBlocker[] {
  if (!allowlist) return [{ code: "missing_allowlist" }];
  const blockers: OperationalClosureBlocker[] = [];
  if (allowlist.targetSha256 !== targetSha256) blockers.push({ code: "allowlist_target_mismatch" });
  if (allowlist.revokedAt) blockers.push({ code: "allowlist_revoked" });
  if (Date.parse(allowlist.approvedAt) > now + OPERATIONAL_CLOSURE_MAX_FUTURE_SKEW_MS) {
    blockers.push({ code: "allowlist_not_yet_valid" });
  }
  if (Date.parse(allowlist.expiresAt) <= now) blockers.push({ code: "allowlist_expired" });
  return blockers;
}

function evaluateCertification(
  certification: OperationalClosureCertification | null,
  expectedTarget: OperationalClosureTarget,
  now: number,
): OperationalClosureBlocker[] {
  if (!certification) return [{ code: "missing_certification" }];
  const blockers: OperationalClosureBlocker[] = [];
  if (canonicalJson(certification.target) !== canonicalJson(expectedTarget)) blockers.push({ code: "certification_target_mismatch" });
  if (certification.status !== "passed") blockers.push({ code: "certification_failed" });
  if (!certification.expiresAt || Date.parse(certification.expiresAt) <= now) blockers.push({ code: "certification_expired" });
  if (certification.revokedAt) blockers.push({ code: "certification_revoked" });

  const startedAt = Date.parse(certification.startedAt);
  const completedAt = Date.parse(certification.completedAt);
  if (completedAt < startedAt) blockers.push({ code: "certification_invalid_time" });
  if (certification.expiresAt
    && (Date.parse(certification.expiresAt) <= completedAt
      || Date.parse(certification.expiresAt) - completedAt > OPERATIONAL_CLOSURE_MAX_CERTIFICATION_LIFETIME_MS)) {
    blockers.push({ code: "certification_invalid_expiry" });
  }
  if (startedAt > now + OPERATIONAL_CLOSURE_MAX_FUTURE_SKEW_MS
    || completedAt > now + OPERATIONAL_CLOSURE_MAX_FUTURE_SKEW_MS) {
    blockers.push({ code: "certification_not_yet_valid" });
  }
  if (now - completedAt > OPERATIONAL_CLOSURE_MAX_DRILL_AGE_MS) blockers.push({ code: "certification_stale" });

  const expectedChecks = requiredCertificationChecks(expectedTarget.capability);
  const byName = new Map<ProviderCertificationCheckName, OperationalClosureCertification["checks"]>();
  for (const check of certification.checks) {
    const existing = byName.get(check.name) ?? [];
    existing.push(check);
    byName.set(check.name, existing);
  }
  for (const checkName of expectedChecks) {
    const matches = byName.get(checkName) ?? [];
    if (matches.length === 0) {
      blockers.push({ code: "certification_missing_check", detail: checkName });
      continue;
    }
    if (matches.length > 1) blockers.push({ code: "certification_duplicate_check", detail: checkName });
    for (const check of matches) {
      const observedAt = Date.parse(check.observedAt);
      if (check.status !== "passed") blockers.push({ code: "certification_failed_check", detail: checkName });
      if (observedAt < startedAt || observedAt > completedAt) {
        blockers.push({ code: "certification_check_outside_run", detail: checkName });
      }
      if (now - observedAt > OPERATIONAL_CLOSURE_MAX_DRILL_AGE_MS) {
        blockers.push({ code: "certification_stale_check", detail: checkName });
      }
    }
  }
  for (const checkName of byName.keys()) {
    if (!expectedChecks.includes(checkName)) blockers.push({ code: "certification_unexpected_check", detail: checkName });
  }
  return blockers;
}

function evaluateCaseSnapshot(
  input: OperationalClosureInput,
  now: number,
): { global: OperationalClosureBlocker[]; cases: OperationalClosureCriticalCase[] } {
  if (!input.caseSnapshot) return { global: [{ code: "missing_case_snapshot" }], cases: [] };
  const blockers: OperationalClosureBlocker[] = [];
  if (input.caseSnapshot.environment !== input.environment) blockers.push({ code: "case_snapshot_environment_mismatch" });
  if (canonicalJson([...input.caseSnapshot.sources].sort()) !== canonicalJson([...OPERATIONAL_CLOSURE_CASE_SOURCES].sort())) {
    blockers.push({ code: "case_snapshot_incomplete" });
  }
  const observedAt = Date.parse(input.caseSnapshot.observedAt);
  if (observedAt > now + OPERATIONAL_CLOSURE_MAX_FUTURE_SKEW_MS) blockers.push({ code: "case_snapshot_not_yet_valid" });
  if (now - observedAt > OPERATIONAL_CLOSURE_MAX_CASE_SNAPSHOT_AGE_MS) blockers.push({ code: "case_snapshot_stale" });
  if (input.caseSnapshot.unresolvedCriticalCases.some((criticalCase) =>
    criticalCase.environment !== input.caseSnapshot!.environment
    || !input.caseSnapshot!.sources.includes(criticalCase.source))) {
    blockers.push({ code: "case_snapshot_incomplete" });
  }
  return { global: blockers, cases: input.caseSnapshot.unresolvedCriticalCases };
}

function evaluateDeviceEvidence(
  entry: OperationalClosureInput["targets"][number],
  targetSha256: string,
  requirements: string[],
  now: number,
): OperationalClosureBlocker[] {
  const blockers: OperationalClosureBlocker[] = [];
  const subjects = new Map<string, OperationalClosureDeviceSubject[]>();
  for (const subject of entry.deviceSubjects) {
    const current = subjects.get(subject.requirement) ?? [];
    current.push(subject);
    subjects.set(subject.requirement, current);
    if (!requirements.includes(subject.requirement)) blockers.push({ code: "unexpected_device_subject", detail: subject.requirement });
  }
  for (const evidence of entry.deviceEvidence) {
    if (!requirements.includes(evidence.requirement)) {
      blockers.push({ code: "unexpected_device_evidence", detail: `${evidence.requirement}:${evidence.platform}` });
    }
  }

  for (const requirement of requirements) {
    const matchingSubjects = subjects.get(requirement) ?? [];
    if (matchingSubjects.length === 0) {
      blockers.push({ code: "missing_device_subject", detail: requirement });
      continue;
    }
    if (matchingSubjects.length > 1) blockers.push({ code: "duplicate_device_subject", detail: requirement });
    const expectedSubjectSha256 = matchingSubjects[0]!.subjectSha256;
    for (const platform of OPERATIONAL_CLOSURE_DEVICE_PLATFORMS) {
      const matches = entry.deviceEvidence.filter((evidence) =>
        evidence.requirement === requirement && evidence.platform === platform);
      if (matches.length === 0) {
        blockers.push({ code: "missing_device_evidence", detail: `${requirement}:${platform}` });
        continue;
      }
      if (matches.length > 1) blockers.push({ code: "duplicate_device_evidence", detail: `${requirement}:${platform}` });
      const evidence = matches[0]!;
      if (evidence.targetSha256 !== targetSha256) blockers.push({ code: "device_target_mismatch", detail: `${requirement}:${platform}` });
      if (evidence.subjectSha256 !== expectedSubjectSha256) blockers.push({ code: "device_subject_mismatch", detail: `${requirement}:${platform}` });
      if (evidence.status !== "passed") blockers.push({ code: "device_evidence_failed", detail: `${requirement}:${platform}` });
      if (evidence.revokedAt) blockers.push({ code: "device_evidence_revoked", detail: `${requirement}:${platform}` });
      const observedAt = Date.parse(evidence.observedAt);
      if (observedAt > now + OPERATIONAL_CLOSURE_MAX_FUTURE_SKEW_MS) {
        blockers.push({ code: "device_evidence_not_yet_valid", detail: `${requirement}:${platform}` });
      }
      if (now - observedAt > OPERATIONAL_CLOSURE_MAX_DEVICE_AGE_MS) {
        blockers.push({ code: "device_evidence_stale", detail: `${requirement}:${platform}` });
      }
      if (Date.parse(evidence.expiresAt) <= now) blockers.push({ code: "device_evidence_expired", detail: `${requirement}:${platform}` });
    }
  }
  return blockers;
}

function parseInput(value: unknown): OperationalClosureInput {
  const input = exactRecord(value, "input", ["version", "environment", "caseSnapshot", "targets"]);
  if (input.version !== OPERATIONAL_CLOSURE_INPUT_VERSION) throw schemaError("Unsupported operational closure input version.");
  if (!Array.isArray(input.targets)) throw schemaError("input.targets must be an array.");
  return {
    version: OPERATIONAL_CLOSURE_INPUT_VERSION,
    environment: safeIdentifier(input.environment, "input.environment", 80),
    caseSnapshot: input.caseSnapshot === null ? null : parseCaseSnapshot(input.caseSnapshot),
    targets: input.targets.map((target, index) => parseTargetEntry(target, `input.targets[${index}]`)),
  };
}

function parseTargetEntry(value: unknown, label: string): OperationalClosureInput["targets"][number] {
  const entry = exactRecord(value, label, ["enabled", "target", "allowlist", "certification", "deviceSubjects", "deviceEvidence"]);
  if (typeof entry.enabled !== "boolean") throw schemaError(`${label}.enabled must be boolean.`);
  if (!Array.isArray(entry.deviceSubjects)) throw schemaError(`${label}.deviceSubjects must be an array.`);
  if (!Array.isArray(entry.deviceEvidence)) throw schemaError(`${label}.deviceEvidence must be an array.`);
  return {
    enabled: entry.enabled,
    target: parseTarget(entry.target, `${label}.target`, entry.enabled),
    allowlist: entry.allowlist === null ? null : parseAllowlist(entry.allowlist, `${label}.allowlist`),
    certification: entry.certification === null ? null : parseCertification(entry.certification, `${label}.certification`),
    deviceSubjects: entry.deviceSubjects.map((subject, index) => parseDeviceSubject(subject, `${label}.deviceSubjects[${index}]`)),
    deviceEvidence: entry.deviceEvidence.map((evidence, index) => parseDeviceEvidence(evidence, `${label}.deviceEvidence[${index}]`)),
  };
}

function parseTarget(value: unknown, label: string, requireCallback = true): OperationalClosureTarget {
  const target = exactRecord(value, label, ["environment", "capability", "provider", "adapterVersion", "credentialVersion", "callbackUrl"]);
  const capability = enumValue(target.capability, PROVIDER_CAPABILITIES, `${label}.capability`);
  const callbackUrl = target.callbackUrl === null ? null : httpsUrl(target.callbackUrl, `${label}.callbackUrl`);
  if (requireCallback && ["whatsapp", "payment", "refund", "logistics", "payout"].includes(capability) && !callbackUrl) {
    throw schemaError(`${label}.callbackUrl is required for ${capability}.`);
  }
  return {
    environment: safeIdentifier(target.environment, `${label}.environment`, 80),
    capability,
    provider: safeIdentifier(target.provider, `${label}.provider`, 80),
    adapterVersion: safeIdentifier(target.adapterVersion, `${label}.adapterVersion`, 120),
    credentialVersion: safeIdentifier(target.credentialVersion, `${label}.credentialVersion`, 120),
    callbackUrl,
  };
}

function parseCertification(value: unknown, label: string): OperationalClosureCertification {
  const certification = exactRecord(value, label, [
    "id", "target", "status", "startedAt", "completedAt", "expiresAt", "revokedAt",
    "reviewedBy", "sourceReference", "checks",
  ]);
  if (!Array.isArray(certification.checks)) throw schemaError(`${label}.checks must be an array.`);
  return {
    id: safeIdentifier(certification.id, `${label}.id`, 160),
    target: parseTarget(certification.target, `${label}.target`),
    status: enumValue(certification.status, ["passed", "failed"] as const, `${label}.status`),
    startedAt: timestamp(certification.startedAt, `${label}.startedAt`),
    completedAt: timestamp(certification.completedAt, `${label}.completedAt`),
    expiresAt: certification.expiresAt === null ? null : timestamp(certification.expiresAt, `${label}.expiresAt`),
    revokedAt: certification.revokedAt === null ? null : timestamp(certification.revokedAt, `${label}.revokedAt`),
    reviewedBy: safeIdentifier(certification.reviewedBy, `${label}.reviewedBy`, 160, true),
    sourceReference: safeIdentifier(certification.sourceReference, `${label}.sourceReference`, 300, true),
    checks: certification.checks.map((item, index) => {
      const check = exactRecord(item, `${label}.checks[${index}]`, ["name", "status", "observedAt"]);
      return {
        name: enumValue(check.name, PROVIDER_CERTIFICATION_CHECKS, `${label}.checks[${index}].name`),
        status: enumValue(check.status, ["passed", "failed"] as const, `${label}.checks[${index}].status`),
        observedAt: timestamp(check.observedAt, `${label}.checks[${index}].observedAt`),
      };
    }),
  };
}

function parseAllowlist(value: unknown, label: string): OperationalClosureAllowlist {
  const allowlist = exactRecord(value, label, [
    "mode", "targetSha256", "scopeSha256", "approvedAt", "expiresAt", "revokedAt", "approvedBy", "sourceReference",
  ]);
  if (allowlist.mode !== "closed_beta") throw schemaError(`${label}.mode must be closed_beta.`);
  return {
    mode: "closed_beta",
    targetSha256: sha256(allowlist.targetSha256, `${label}.targetSha256`),
    scopeSha256: sha256(allowlist.scopeSha256, `${label}.scopeSha256`),
    approvedAt: timestamp(allowlist.approvedAt, `${label}.approvedAt`),
    expiresAt: timestamp(allowlist.expiresAt, `${label}.expiresAt`),
    revokedAt: allowlist.revokedAt === null ? null : timestamp(allowlist.revokedAt, `${label}.revokedAt`),
    approvedBy: safeIdentifier(allowlist.approvedBy, `${label}.approvedBy`, 160, true),
    sourceReference: safeIdentifier(allowlist.sourceReference, `${label}.sourceReference`, 300, true),
  };
}

function parseDeviceSubject(value: unknown, label: string): OperationalClosureDeviceSubject {
  const subject = exactRecord(value, label, ["requirement", "subjectSha256"]);
  return {
    requirement: safeIdentifier(subject.requirement, `${label}.requirement`, 100),
    subjectSha256: sha256(subject.subjectSha256, `${label}.subjectSha256`),
  };
}

function parseDeviceEvidence(value: unknown, label: string): OperationalClosureDeviceEvidence {
  const evidence = exactRecord(value, label, [
    "id", "requirement", "platform", "targetSha256", "subjectSha256", "status", "observedAt", "expiresAt",
    "revokedAt", "clientVersion", "osVersion", "deviceModelSha256", "reviewedBy", "sourceReference",
  ]);
  return {
    id: safeIdentifier(evidence.id, `${label}.id`, 160),
    requirement: safeIdentifier(evidence.requirement, `${label}.requirement`, 100),
    platform: enumValue(evidence.platform, OPERATIONAL_CLOSURE_DEVICE_PLATFORMS, `${label}.platform`),
    targetSha256: sha256(evidence.targetSha256, `${label}.targetSha256`),
    subjectSha256: sha256(evidence.subjectSha256, `${label}.subjectSha256`),
    status: enumValue(evidence.status, ["passed", "failed"] as const, `${label}.status`),
    observedAt: timestamp(evidence.observedAt, `${label}.observedAt`),
    expiresAt: timestamp(evidence.expiresAt, `${label}.expiresAt`),
    revokedAt: evidence.revokedAt === null ? null : timestamp(evidence.revokedAt, `${label}.revokedAt`),
    clientVersion: safeIdentifier(evidence.clientVersion, `${label}.clientVersion`, 120, true),
    osVersion: safeIdentifier(evidence.osVersion, `${label}.osVersion`, 120, true),
    deviceModelSha256: sha256(evidence.deviceModelSha256, `${label}.deviceModelSha256`),
    reviewedBy: safeIdentifier(evidence.reviewedBy, `${label}.reviewedBy`, 160, true),
    sourceReference: safeIdentifier(evidence.sourceReference, `${label}.sourceReference`, 300, true),
  };
}

function parseCaseSnapshot(value: unknown): OperationalClosureCaseSnapshot {
  const snapshot = exactRecord(value, "input.caseSnapshot", [
    "complete", "environment", "observedAt", "sources", "sourceReference", "unresolvedCriticalCases",
  ]);
  if (snapshot.complete !== true) throw schemaError("input.caseSnapshot.complete must be true.");
  if (!Array.isArray(snapshot.sources)) throw schemaError("input.caseSnapshot.sources must be an array.");
  if (!Array.isArray(snapshot.unresolvedCriticalCases)) throw schemaError("input.caseSnapshot.unresolvedCriticalCases must be an array.");
  return {
    complete: true,
    environment: safeIdentifier(snapshot.environment, "input.caseSnapshot.environment", 80),
    observedAt: timestamp(snapshot.observedAt, "input.caseSnapshot.observedAt"),
    sources: snapshot.sources.map((source, index) =>
      enumValue(source, OPERATIONAL_CLOSURE_CASE_SOURCES, `input.caseSnapshot.sources[${index}]`)),
    sourceReference: safeIdentifier(snapshot.sourceReference, "input.caseSnapshot.sourceReference", 300, true),
    unresolvedCriticalCases: snapshot.unresolvedCriticalCases.map((item, index) =>
      parseCriticalCase(item, `input.caseSnapshot.unresolvedCriticalCases[${index}]`)),
  };
}

function parseCriticalCase(value: unknown, label: string): OperationalClosureCriticalCase {
  const item = exactRecord(value, label, [
    "id", "source", "environment", "capability", "targetSha256", "provider", "severity", "status", "lastSeenAt",
  ]);
  if (item.severity !== "critical") throw schemaError(`${label}.severity must be critical.`);
  return {
    id: safeIdentifier(item.id, `${label}.id`, 160),
    source: enumValue(item.source, OPERATIONAL_CLOSURE_CASE_SOURCES, `${label}.source`),
    environment: safeIdentifier(item.environment, `${label}.environment`, 80),
    capability: item.capability === null ? null : enumValue(item.capability, PROVIDER_CAPABILITIES, `${label}.capability`),
    targetSha256: item.targetSha256 === null ? null : sha256(item.targetSha256, `${label}.targetSha256`),
    provider: item.provider === null ? null : safeIdentifier(item.provider, `${label}.provider`, 80),
    severity: "critical",
    status: enumValue(item.status, ["open", "acknowledged"] as const, `${label}.status`),
    lastSeenAt: timestamp(item.lastSeenAt, `${label}.lastSeenAt`),
  };
}

function exactRecord(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw schemaError(`${label} must be an object.`);
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !keys.includes(key));
  if (unknown.length > 0) throw schemaError(`${label} contains unknown fields: ${unknown.sort().join(", ")}.`);
  const missing = keys.filter((key) => !Object.hasOwn(record, key));
  if (missing.length > 0) throw schemaError(`${label} is missing fields: ${missing.join(", ")}.`);
  return record;
}

function safeIdentifier(value: unknown, label: string, maximumLength: number, allowAtPlus = false): string {
  if (typeof value !== "string") throw schemaError(`${label} must be a string.`);
  const normalized = value.trim();
  const pattern = allowAtPlus ? /^[A-Za-z0-9][A-Za-z0-9@._:/+#-]*$/ : /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
  if (!normalized || normalized.length > maximumLength || !pattern.test(normalized)) {
    throw schemaError(`${label} is not a safe non-secret identifier.`);
  }
  return normalized;
}

function timestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || !Number.isFinite(Date.parse(value))) {
    throw schemaError(`${label} must be an ISO timestamp.`);
  }
  return new Date(value).toISOString();
}

function sha256(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value.toLowerCase())) {
    throw schemaError(`${label} must be a SHA-256 hex digest.`);
  }
  return value.toLowerCase();
}

function httpsUrl(value: unknown, label: string): string {
  if (typeof value !== "string") throw schemaError(`${label} must be an HTTPS URL.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw schemaError(`${label} must be an HTTPS URL.`);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw schemaError(`${label} must be a safe HTTPS URL.`);
  return url.toString();
}

function enumValue<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== "string" || !values.includes(value as T)) throw schemaError(`${label} is unsupported.`);
  return value as T;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function uniqueBlockers(blockers: OperationalClosureBlocker[]): OperationalClosureBlocker[] {
  const byKey = new Map<string, OperationalClosureBlocker>();
  for (const blocker of blockers) byKey.set(`${blocker.code}:${blocker.detail ?? ""}`, blocker);
  return [...byKey.values()].sort((left, right) =>
    `${left.code}:${left.detail ?? ""}`.localeCompare(`${right.code}:${right.detail ?? ""}`));
}

function schemaError(message: string): OperationalClosureSchemaError {
  return new OperationalClosureSchemaError(message);
}
