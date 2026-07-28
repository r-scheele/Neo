import {
  CAPABILITY_FLAGS,
  CAPABILITY_REGISTRY,
  evaluateCapabilityTruth,
  type CapabilityFlag,
  type CapabilityId,
  type CapabilityProfile,
  type CapabilityScenarioEvidence,
  type CapabilityTruthSnapshot,
} from "./capabilities";
import type { AppDatabase } from "./db";
import type { RuntimeEnv } from "./env";
import {
  providerCertificationOperationsPage,
  type ProviderCapability,
  type ProviderCertificationTarget,
} from "./provider-certification";

export async function runtimeCapabilityTruth(
  db: AppDatabase,
  input: {
    env: RuntimeEnv;
    providerTargets: Record<ProviderCapability, ProviderCertificationTarget>;
    closedBetaEnabled: boolean;
    scenarioEvidence?: readonly CapabilityScenarioEvidence[];
    now?: string;
  },
): Promise<CapabilityTruthSnapshot> {
  const now = input.now ?? new Date().toISOString();
  const profile = capabilityProfile(input.env, input.closedBetaEnabled);
  const flags = Object.fromEntries(CAPABILITY_FLAGS.map((flag) => [flag, input.env[flag] === true])) as Record<CapabilityFlag, boolean>;
  const capabilities = Object.fromEntries(CAPABILITY_REGISTRY.map((definition) => {
    const requiredFlags = [
      ...definition.requiredFlags,
      ...(definition.profileFlags?.[profile] ?? []),
    ];
    return [definition.id, requiredFlags.every((flag) => flags[flag] === true)];
  })) as Record<CapabilityId, boolean>;
  const environment = input.env.PROVIDER_CERTIFICATION_ENVIRONMENT ?? input.env.APP_ENV;
  const certifications = await providerCertificationOperationsPage(db, environment);
  return evaluateCapabilityTruth({
    profile,
    flags,
    deployment: {
      profile,
      environment,
      applicationRelease: input.env.APPLICATION_RELEASE?.trim() || "unversioned",
      observedAt: now,
      capabilities,
    },
    scenarioEvidence: input.scenarioEvidence ?? [],
    expectedProviderTargets: input.providerTargets,
    certifications: certifications.map((run) => ({
      target: run.target,
      status: run.status,
      completedAt: run.completedAt,
      ...(run.expiresAt ? { expiresAt: run.expiresAt } : {}),
      ...(run.revokedAt ? { revokedAt: run.revokedAt } : {}),
    })),
    now,
  });
}

function capabilityProfile(env: RuntimeEnv, closedBetaEnabled: boolean): CapabilityProfile {
  if (env.APP_ENV === "local") return "local";
  if (env.APP_ENV === "test") return "test";
  return closedBetaEnabled ? "closed_beta" : "public_beta";
}
