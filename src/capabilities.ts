import type { ProviderCapability, ProviderCertificationRun, ProviderCertificationTarget } from "./provider-certification";

export const CAPABILITY_REGISTRY_VERSION = "neo-capability-registry-v1" as const;

export const CAPABILITY_PROFILES = ["local", "test", "closed_beta", "public_beta"] as const;
export type CapabilityProfile = (typeof CAPABILITY_PROFILES)[number];

export const CAPABILITY_FLAGS = [
  "AUTOMATED_COMMERCE_WRITES_ENABLED",
  "CLOSED_BETA_PROVIDER_WRITES_ENABLED",
  "PAYOUT_TRANSFERS_ENABLED",
  "PAYMENT_REFUNDS_ENABLED",
  "ASSISTANT_DIALOGUE_POLICY_ENABLED",
  "ASSISTANT_GROUNDED_RESPONSE_ENABLED",
  "WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED",
  "SELLER_CATALOG_IMPORT_ENABLED",
  "RETENTION_SELLER_ATTENTION_ENABLED",
  "RETENTION_POST_PURCHASE_ENABLED",
  "RETENTION_REORDER_ENABLED",
  "RETENTION_SAVED_INTENTS_ENABLED",
  "RETENTION_ALERTS_ENABLED",
  "RETENTION_PERSONALIZATION_ENABLED",
  "PRIVACY_FULFILMENT_EXECUTION_ENABLED",
] as const;
export type CapabilityFlag = (typeof CAPABILITY_FLAGS)[number];

export type CapabilityId =
  | "catalogue_discovery"
  | "conversation_policy"
  | "grounded_responses"
  | "buyer_checkout_flow"
  | "payment_confirmation"
  | "refund_execution"
  | "courier_booking"
  | "seller_catalog_import"
  | "payout_transfer"
  | "retention_seller_attention"
  | "retention_post_purchase"
  | "retention_reorder"
  | "retention_saved_intents"
  | "retention_alerts"
  | "retention_personalization"
  | "privacy_fulfilment";

export type CapabilityDefinition = {
  id: CapabilityId;
  label: string;
  codeSupport: "implemented" | "partial" | "absent";
  boundary: string;
  requiredFlags: readonly CapabilityFlag[];
  profileFlags?: Readonly<Partial<Record<CapabilityProfile, readonly CapabilityFlag[]>>>;
  requiredScenarioIds: readonly string[];
  providerCapability?: ProviderCapability;
};

export const CAPABILITY_REGISTRY: readonly CapabilityDefinition[] = [
  definition("catalogue_discovery", "Published catalogue discovery", "implemented",
    "Only published, active and in-stock catalogue facts are available.", [], ["B02", "B05", "B06"]),
  definition("conversation_policy", "Deterministic conversation policy", "implemented",
    "Planner-mediated turns retain deterministic safety and recovery boundaries.",
    ["ASSISTANT_DIALOGUE_POLICY_ENABLED"], ["B01", "B04", "X01"]),
  definition("grounded_responses", "Grounded response composition", "implemented",
    "Generated copy is available only when the grounded composer flag and scenario evidence agree.",
    ["ASSISTANT_GROUNDED_RESPONSE_ENABLED"], ["B01", "X10"]),
  definition("buyer_checkout_flow", "Buyer checkout Flow", "implemented",
    "A signed checkout Flow stages data; only the separately confirmed action may write.",
    ["WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED"], ["B10", "B11", "B12", "B13", "B14", "B15"], "whatsapp"),
  definition("payment_confirmation", "Payment initialization and confirmation", "implemented",
    "Initialization is gated; only an authoritative callback confirms payment.",
    ["AUTOMATED_COMMERCE_WRITES_ENABLED"], ["B14", "B15", "B16"], "payment", {
      closed_beta: ["CLOSED_BETA_PROVIDER_WRITES_ENABLED"],
    }),
  definition("refund_execution", "Refund execution", "implemented",
    "Refund execution requires its kill switch, exact evidence and exact provider target.",
    ["AUTOMATED_COMMERCE_WRITES_ENABLED", "PAYMENT_REFUNDS_ENABLED"], ["B20", "X03"], "refund", {
      closed_beta: ["CLOSED_BETA_PROVIDER_WRITES_ENABLED"],
    }),
  definition("courier_booking", "Courier booking", "implemented",
    "Booking requires the current accepted quote and exact logistics certification.",
    ["AUTOMATED_COMMERCE_WRITES_ENABLED"], ["B12", "B17", "X04"], "logistics", {
      closed_beta: ["CLOSED_BETA_PROVIDER_WRITES_ENABLED"],
    }),
  definition("seller_catalog_import", "Seller catalogue import", "implemented",
    "Import remains preview-first, owner-bound and default off until exact Meta certification.",
    ["SELLER_CATALOG_IMPORT_ENABLED"], ["S04", "S05", "S06"], "meta_catalogue"),
  definition("payout_transfer", "Seller payout transfer", "implemented",
    "Transfer requires explicit review, its kill switch and exact payout certification.",
    ["AUTOMATED_COMMERCE_WRITES_ENABLED", "PAYOUT_TRANSFERS_ENABLED"], ["S16", "X05"], "payout", {
      closed_beta: ["CLOSED_BETA_PROVIDER_WRITES_ENABLED"],
    }),
  definition("retention_seller_attention", "Seller attention", "implemented",
    "Read-only seller attention remains independently switchable.",
    ["RETENTION_SELLER_ATTENTION_ENABLED"], ["S11", "S12"]),
  definition("retention_post_purchase", "Post-purchase controls", "implemented",
    "Post-purchase controls cannot mutate a provider without their existing action gate.",
    ["RETENTION_POST_PURCHASE_ENABLED"], ["B17", "B18", "B19"]),
  definition("retention_reorder", "Cart-only reorder", "implemented",
    "Reorder creates a current cart only and never silently repeats payment or delivery.",
    ["RETENTION_REORDER_ENABLED"], ["B21", "B22"]),
  definition("retention_saved_intents", "Saved intents", "implemented",
    "Saved intent activation remains blocked unless the deployment and privacy prerequisites agree.",
    ["RETENTION_SAVED_INTENTS_ENABLED"], ["B23", "X08"]),
  definition("retention_alerts", "Consent-bound alerts", "implemented",
    "Alerts require explicit purpose consent, current opt-out checks and delivery evidence.",
    ["RETENTION_ALERTS_ENABLED"], ["B23", "X08"], "whatsapp"),
  definition("retention_personalization", "Deterministic personalisation", "implemented",
    "The current request wins; no sensitive or model-invented preference is accepted.",
    ["RETENTION_PERSONALIZATION_ENABLED"], ["B24", "X08"]),
  definition("privacy_fulfilment", "Privacy deletion fulfilment", "implemented",
    "Completion requires every registered domain postcondition; destructive execution is independently default-off and provider records require reviewed evidence or an exact legal hold.",
    ["PRIVACY_FULFILMENT_EXECUTION_ENABLED"], ["B25", "X08"]),
] as const;

export type CapabilityDeploymentObservation = {
  profile: string;
  environment: string;
  applicationRelease: string;
  observedAt: string;
  capabilities: Readonly<Partial<Record<CapabilityId, boolean>>>;
};

export type CapabilityScenarioEvidence = {
  id: string;
  status: "passed" | "failed";
  applicationRelease: string;
  observedAt: string;
};

export type CapabilityCertificationObservation = Pick<
  ProviderCertificationRun,
  "status" | "completedAt" | "expiresAt" | "revokedAt"
> & {
  target: ProviderCertificationTarget;
};

export type CapabilityTruthInput = {
  profile: string;
  flags: Readonly<Partial<Record<CapabilityFlag, boolean>>>;
  deployment?: CapabilityDeploymentObservation;
  scenarioEvidence: readonly CapabilityScenarioEvidence[];
  expectedProviderTargets: Readonly<Partial<Record<ProviderCapability, ProviderCertificationTarget>>>;
  certifications: readonly CapabilityCertificationObservation[];
  now?: string;
  maximumDeploymentAgeMs?: number;
  maximumEvidenceAgeMs?: number;
  maximumCertificationAgeMs?: number;
  registry?: readonly CapabilityDefinition[];
};

export type CapabilityTruthIssueCode =
  | "unknown_profile"
  | "invalid_timestamp"
  | "missing_deployment_observation"
  | "deployment_profile_mismatch"
  | "deployment_environment_mismatch"
  | "stale_deployment_observation"
  | "missing_flag"
  | "unsupported_enablement"
  | "missing_capability_observation"
  | "deployment_contradiction"
  | "missing_scenario_evidence"
  | "failed_scenario_evidence"
  | "stale_scenario_evidence"
  | "evidence_release_mismatch"
  | "missing_provider_target"
  | "missing_certification"
  | "stale_certification"
  | "failed_certification"
  | "revoked_certification";

export type CapabilityTruthIssue = {
  code: CapabilityTruthIssueCode;
  capabilityId?: CapabilityId;
  detail: string;
};

export type CapabilityTruthEntry = {
  id: CapabilityId;
  label: string;
  status: "available" | "disabled" | "blocked" | "unsupported";
  configuredEnabled: boolean;
  deployedEnabled: boolean;
  evidenceComplete: boolean;
  certification: "not_required" | "valid" | "invalid";
  boundary: string;
  scenarioEvidenceIds: readonly string[];
  issues: readonly CapabilityTruthIssue[];
};

export type CapabilityTruthSnapshot = {
  version: typeof CAPABILITY_REGISTRY_VERSION;
  profile: string;
  environment?: string;
  applicationRelease?: string;
  observedAt?: string;
  generatedAt: string;
  valid: boolean;
  contradictionCount: number;
  unsupportedEnabledCapabilityCount: number;
  issues: readonly CapabilityTruthIssue[];
  capabilities: readonly CapabilityTruthEntry[];
};

export class CapabilityTruthError extends Error {
  constructor(readonly snapshot: CapabilityTruthSnapshot) {
    super(`Capability truth rejected with ${snapshot.issues.length} blocking issue(s).`);
    this.name = "CapabilityTruthError";
  }
}

const DAY_MS = 24 * 60 * 60_000;
const PROFILE_SET = new Set<string>(CAPABILITY_PROFILES);
const PLACEHOLDER_TARGET_PARTS = new Set(["", "unversioned", "unknown"]);

export function evaluateCapabilityTruth(input: CapabilityTruthInput): CapabilityTruthSnapshot {
  const registry = input.registry ?? CAPABILITY_REGISTRY;
  validateCapabilityRegistry(registry);
  const now = timestamp(input.now ?? new Date().toISOString());
  const commonIssues: CapabilityTruthIssue[] = [];
  const profile = PROFILE_SET.has(input.profile) ? input.profile as CapabilityProfile : undefined;
  if (!profile) commonIssues.push(issue("unknown_profile", undefined, `Unknown capability profile: ${safeText(input.profile)}.`));

  const deployment = input.deployment;
  if (!deployment) {
    commonIssues.push(issue("missing_deployment_observation", undefined, "A release-bound deployment observation is required."));
  } else {
    if (deployment.profile !== input.profile) {
      commonIssues.push(issue("deployment_profile_mismatch", undefined,
        `Deployment profile ${safeText(deployment.profile)} does not match requested profile ${safeText(input.profile)}.`));
    }
    const observedAt = parsedTimestamp(deployment.observedAt);
    if (observedAt === undefined) {
      commonIssues.push(issue("invalid_timestamp", undefined, "Deployment observation time is invalid."));
    } else if (now - observedAt > (input.maximumDeploymentAgeMs ?? DAY_MS) || observedAt > now) {
      commonIssues.push(issue("stale_deployment_observation", undefined, "Deployment observation is stale or from the future."));
    }
    if (!deployment.environment.trim() || !deployment.applicationRelease.trim()) {
      commonIssues.push(issue("deployment_environment_mismatch", undefined,
        "Deployment environment and immutable application release are required."));
    }
  }

  const evidenceById = newestEvidenceById(input.scenarioEvidence);
  const capabilities = registry.map((definition) => evaluateCapability({
    definition,
    profile,
    flags: input.flags,
    deployment,
    evidenceById,
    expectedProviderTargets: input.expectedProviderTargets,
    certifications: input.certifications,
    now,
    maximumEvidenceAgeMs: input.maximumEvidenceAgeMs ?? DAY_MS,
    maximumCertificationAgeMs: input.maximumCertificationAgeMs ?? 90 * DAY_MS,
    commonIssues,
  }));
  const issues = [...commonIssues, ...capabilities.flatMap((entry) => entry.issues)]
    .sort(compareIssues);

  return {
    version: CAPABILITY_REGISTRY_VERSION,
    profile: input.profile,
    environment: deployment?.environment,
    applicationRelease: deployment?.applicationRelease,
    observedAt: deployment?.observedAt,
    generatedAt: new Date(now).toISOString(),
    valid: issues.length === 0,
    contradictionCount: issues.filter((candidate) =>
      candidate.code === "deployment_contradiction" ||
      candidate.code === "deployment_profile_mismatch" ||
      candidate.code === "deployment_environment_mismatch").length,
    unsupportedEnabledCapabilityCount: issues.filter((candidate) => candidate.code === "unsupported_enablement").length,
    issues,
    capabilities,
  };
}

export function assertCapabilityTruth(input: CapabilityTruthInput | CapabilityTruthSnapshot): CapabilityTruthSnapshot {
  const snapshot = "version" in input ? input : evaluateCapabilityTruth(input);
  if (!snapshot.valid) throw new CapabilityTruthError(snapshot);
  return snapshot;
}

export function capabilityHealthSnapshot(snapshot: CapabilityTruthSnapshot): {
  version: string;
  profile: string;
  environment?: string;
  applicationRelease?: string;
  observedAt?: string;
  valid: boolean;
  contradictionCount: number;
  unsupportedEnabledCapabilityCount: number;
  capabilities: Array<{
    id: CapabilityId;
    status: CapabilityTruthEntry["status"];
    configured: boolean;
    enabled: boolean;
    tested: boolean;
    deployed: boolean;
    certified: boolean;
    evidenceComplete: boolean;
    certification: CapabilityTruthEntry["certification"];
    issueCodes: CapabilityTruthIssueCode[];
  }>;
} {
  return {
    version: snapshot.version,
    profile: snapshot.profile,
    environment: snapshot.environment,
    applicationRelease: snapshot.applicationRelease,
    observedAt: snapshot.observedAt,
    valid: snapshot.valid,
    contradictionCount: snapshot.contradictionCount,
    unsupportedEnabledCapabilityCount: snapshot.unsupportedEnabledCapabilityCount,
    capabilities: snapshot.capabilities.map((entry) => ({
      id: entry.id,
      status: entry.status,
      configured: entry.configuredEnabled,
      enabled: entry.configuredEnabled && entry.status !== "unsupported",
      tested: entry.evidenceComplete,
      deployed: entry.deployedEnabled,
      certified: entry.certification === "valid",
      evidenceComplete: entry.evidenceComplete,
      certification: entry.certification,
      issueCodes: entry.issues.map((candidate) => candidate.code),
    })),
  };
}

export function capabilityClaimsSnapshot(snapshot: CapabilityTruthSnapshot): Array<{
  id: CapabilityId;
  capability: string;
  claim: "Available" | "Disabled" | "Blocked" | "Not available";
  boundary: string;
  evidenceIds: readonly string[];
}> {
  return snapshot.capabilities.map((entry) => ({
    id: entry.id,
    capability: entry.label,
    claim: entry.status === "available" ? "Available"
      : entry.status === "disabled" ? "Disabled"
        : entry.status === "unsupported" ? "Not available"
          : "Blocked",
    boundary: entry.boundary,
    evidenceIds: entry.scenarioEvidenceIds,
  }));
}

export function validateCapabilityRegistry(registry: readonly CapabilityDefinition[]): void {
  const ids = new Set<string>();
  for (const entry of registry) {
    if (ids.has(entry.id)) throw new Error(`Duplicate capability registry id: ${entry.id}.`);
    ids.add(entry.id);
    if (!entry.label.trim() || !entry.boundary.trim()) throw new Error(`Capability ${entry.id} requires a label and boundary.`);
    if (new Set(entry.requiredFlags).size !== entry.requiredFlags.length) {
      throw new Error(`Capability ${entry.id} repeats a required flag.`);
    }
    if (new Set(entry.requiredScenarioIds).size !== entry.requiredScenarioIds.length || entry.requiredScenarioIds.length === 0) {
      throw new Error(`Capability ${entry.id} requires unique scenario evidence ids.`);
    }
  }
}

type EvaluationContext = {
  definition: CapabilityDefinition;
  profile?: CapabilityProfile;
  flags: CapabilityTruthInput["flags"];
  deployment?: CapabilityDeploymentObservation;
  evidenceById: Map<string, CapabilityScenarioEvidence>;
  expectedProviderTargets: CapabilityTruthInput["expectedProviderTargets"];
  certifications: CapabilityTruthInput["certifications"];
  now: number;
  maximumEvidenceAgeMs: number;
  maximumCertificationAgeMs: number;
  commonIssues: CapabilityTruthIssue[];
};

function evaluateCapability(context: EvaluationContext): CapabilityTruthEntry {
  const { definition } = context;
  const issues: CapabilityTruthIssue[] = [];
  const requiredFlags = [
    ...definition.requiredFlags,
    ...(context.profile ? definition.profileFlags?.[context.profile] ?? [] : []),
  ];
  const uniqueFlags = [...new Set(requiredFlags)];
  for (const flag of uniqueFlags) {
    if (!Object.hasOwn(context.flags, flag)) {
      issues.push(issue("missing_flag", definition.id, `Required flag ${flag} was not observed.`));
    }
  }
  const configuredEnabled = uniqueFlags.every((flag) => context.flags[flag] === true);
  if (configuredEnabled && definition.codeSupport !== "implemented") {
    issues.push(issue("unsupported_enablement", definition.id,
      `${definition.label} cannot be enabled because code support is ${definition.codeSupport}.`));
  }

  const observed = context.deployment?.capabilities[definition.id];
  if (observed === undefined) {
    issues.push(issue("missing_capability_observation", definition.id,
      `Deployment did not report ${definition.id}.`));
  } else if (observed !== configuredEnabled) {
    issues.push(issue("deployment_contradiction", definition.id,
      `Deployment reports ${observed ? "enabled" : "disabled"} while observed flags resolve to ${configuredEnabled ? "enabled" : "disabled"}.`));
  }

  let evidenceComplete = false;
  if (configuredEnabled) {
    evidenceComplete = true;
    for (const scenarioId of definition.requiredScenarioIds) {
      const evidence = context.evidenceById.get(scenarioId);
      if (!evidence) {
        evidenceComplete = false;
        issues.push(issue("missing_scenario_evidence", definition.id, `Scenario ${scenarioId} has no evidence.`));
        continue;
      }
      if (evidence.status !== "passed") {
        evidenceComplete = false;
        issues.push(issue("failed_scenario_evidence", definition.id, `Scenario ${scenarioId} did not pass.`));
      }
      const observedAt = parsedTimestamp(evidence.observedAt);
      if (observedAt === undefined || context.now - observedAt > context.maximumEvidenceAgeMs || observedAt > context.now) {
        evidenceComplete = false;
        issues.push(issue("stale_scenario_evidence", definition.id, `Scenario ${scenarioId} evidence is stale, future-dated or invalid.`));
      }
      if (!context.deployment || evidence.applicationRelease !== context.deployment.applicationRelease) {
        evidenceComplete = false;
        issues.push(issue("evidence_release_mismatch", definition.id,
          `Scenario ${scenarioId} does not match the observed application release.`));
      }
    }
  }

  let certification: CapabilityTruthEntry["certification"] = "not_required";
  if (configuredEnabled && definition.providerCapability &&
      (context.profile === "closed_beta" || context.profile === "public_beta")) {
    certification = evaluateCertification(context, definition.providerCapability, issues);
  }

  const inheritedBlock = context.commonIssues.length > 0;
  const hasIssue = inheritedBlock || issues.length > 0;
  const status: CapabilityTruthEntry["status"] =
    definition.codeSupport !== "implemented" ? "unsupported"
      : hasIssue ? "blocked"
        : !configuredEnabled ? "disabled"
          : observed === true && evidenceComplete && certification !== "invalid" ? "available"
            : "blocked";

  return {
    id: definition.id,
    label: definition.label,
    status,
    configuredEnabled,
    deployedEnabled: observed === true,
    evidenceComplete,
    certification,
    boundary: definition.boundary,
    scenarioEvidenceIds: [...definition.requiredScenarioIds],
    issues: issues.sort(compareIssues),
  };
}

function evaluateCertification(
  context: EvaluationContext,
  providerCapability: ProviderCapability,
  issues: CapabilityTruthIssue[],
): CapabilityTruthEntry["certification"] {
  const expected = context.expectedProviderTargets[providerCapability];
  if (!expected || expected.capability !== providerCapability || targetHasPlaceholder(expected)) {
    issues.push(issue("missing_provider_target", context.definition.id,
      `An exact non-placeholder ${providerCapability} provider target is required.`));
    return "invalid";
  }
  if (!context.deployment || expected.environment !== context.deployment.environment) {
    issues.push(issue("deployment_environment_mismatch", context.definition.id,
      `The ${providerCapability} certification target does not match the observed deployment environment.`));
    return "invalid";
  }
  const exact = context.certifications.find((candidate) => targetsEqual(candidate.target, expected));
  if (!exact) {
    issues.push(issue("missing_certification", context.definition.id,
      `Exact-target ${providerCapability} certification is missing.`));
    return "invalid";
  }
  if (exact.status !== "passed") {
    issues.push(issue("failed_certification", context.definition.id,
      `Exact-target ${providerCapability} certification failed.`));
    return "invalid";
  }
  if (exact.revokedAt) {
    issues.push(issue("revoked_certification", context.definition.id,
      `Exact-target ${providerCapability} certification was revoked.`));
    return "invalid";
  }
  const completedAt = parsedTimestamp(exact.completedAt);
  const expiresAt = parsedTimestamp(exact.expiresAt);
  if (completedAt === undefined || expiresAt === undefined || expiresAt <= context.now ||
      context.now - completedAt > context.maximumCertificationAgeMs || completedAt > context.now) {
    issues.push(issue("stale_certification", context.definition.id,
      `Exact-target ${providerCapability} certification is expired, stale, future-dated or invalid.`));
    return "invalid";
  }
  return "valid";
}

function definition(
  id: CapabilityId,
  label: string,
  codeSupport: CapabilityDefinition["codeSupport"],
  boundary: string,
  requiredFlags: readonly CapabilityFlag[],
  requiredScenarioIds: readonly string[],
  providerCapability?: ProviderCapability,
  profileFlags?: CapabilityDefinition["profileFlags"],
): CapabilityDefinition {
  return { id, label, codeSupport, boundary, requiredFlags, requiredScenarioIds, providerCapability, profileFlags };
}

function newestEvidenceById(evidence: readonly CapabilityScenarioEvidence[]): Map<string, CapabilityScenarioEvidence> {
  const result = new Map<string, CapabilityScenarioEvidence>();
  for (const candidate of evidence) {
    const current = result.get(candidate.id);
    if (!current || (parsedTimestamp(candidate.observedAt) ?? Number.NEGATIVE_INFINITY) >
      (parsedTimestamp(current.observedAt) ?? Number.NEGATIVE_INFINITY)) {
      result.set(candidate.id, candidate);
    }
  }
  return result;
}

function targetsEqual(left: ProviderCertificationTarget, right: ProviderCertificationTarget): boolean {
  return left.environment === right.environment &&
    left.capability === right.capability &&
    left.provider === right.provider &&
    left.adapterVersion === right.adapterVersion &&
    left.credentialVersion === right.credentialVersion &&
    (left.callbackUrl ?? undefined) === (right.callbackUrl ?? undefined);
}

function targetHasPlaceholder(target: ProviderCertificationTarget): boolean {
  return [target.environment, target.provider, target.adapterVersion, target.credentialVersion]
    .some((part) => PLACEHOLDER_TARGET_PARTS.has(part.trim().toLowerCase()));
}

function parsedTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const result = Date.parse(value);
  return Number.isFinite(result) ? result : undefined;
}

function timestamp(value: string): number {
  const result = parsedTimestamp(value);
  if (result === undefined) throw new Error("Capability truth evaluation time is invalid.");
  return result;
}

function issue(code: CapabilityTruthIssueCode, capabilityId: CapabilityId | undefined, detail: string): CapabilityTruthIssue {
  return { code, capabilityId, detail };
}

function compareIssues(left: CapabilityTruthIssue, right: CapabilityTruthIssue): number {
  return (left.capabilityId ?? "").localeCompare(right.capabilityId ?? "") ||
    left.code.localeCompare(right.code) ||
    left.detail.localeCompare(right.detail);
}

function safeText(value: string): string {
  return value.trim().slice(0, 80).replace(/[^a-zA-Z0-9_.-]/g, "?") || "(empty)";
}
