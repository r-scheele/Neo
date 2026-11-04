import type { AppDatabase } from "./db";
import type { RuntimeEnv } from "./env";
import {
  evaluateOperationalClosure,
  OPERATIONAL_CLOSURE_INPUT_VERSION,
  type OperationalClosureInput,
  type OperationalClosureSnapshot,
} from "./operational-closure";
import {
  PROVIDER_CAPABILITIES,
  providerCertificationOperationsPage,
  type ProviderCapability,
  type ProviderCertificationRun,
  type ProviderCertificationTarget,
} from "./provider-certification";

export async function runtimeOperationalClosure(
  db: AppDatabase,
  input: {
    env: RuntimeEnv;
    targets: Record<ProviderCapability, ProviderCertificationTarget>;
    evidence?: OperationalClosureInput;
    now?: Date;
  },
): Promise<OperationalClosureSnapshot> {
  if (input.evidence) return evaluateOperationalClosure(input.evidence, { now: input.now });

  const environment = input.env.PROVIDER_CERTIFICATION_ENVIRONMENT ?? input.env.APP_ENV;
  const runs = await providerCertificationOperationsPage(db, environment);
  const evidence: OperationalClosureInput = {
    version: OPERATIONAL_CLOSURE_INPUT_VERSION,
    environment,
    caseSnapshot: null,
    targets: PROVIDER_CAPABILITIES.map((capability) => {
      const target = input.targets[capability];
      return {
        enabled: capabilityEnabled(input.env, capability),
        target: {
          ...target,
          callbackUrl: safeCallbackUrl(target.callbackUrl),
        },
        allowlist: null,
        certification: certificationForTarget(runs, target),
        deviceSubjects: [],
        deviceEvidence: [],
      };
    }),
  };
  return evaluateOperationalClosure(evidence, { now: input.now });
}

function capabilityEnabled(env: RuntimeEnv, capability: ProviderCapability): boolean {
  switch (capability) {
    case "whatsapp":
      return env.CLOSED_BETA_PROVIDER_WRITES_ENABLED === true
        || env.WHATSAPP_BUYER_CHECKOUT_FLOW_ENABLED === true
        || env.RETENTION_ALERTS_ENABLED === true;
    case "meta_catalogue":
      return env.SELLER_CATALOG_IMPORT_ENABLED === true;
    case "payment":
    case "logistics":
      return env.AUTOMATED_COMMERCE_WRITES_ENABLED === true;
    case "refund":
      return env.AUTOMATED_COMMERCE_WRITES_ENABLED === true && env.PAYMENT_REFUNDS_ENABLED === true;
    case "object_storage":
      return env.MOCK_UPLOAD_PROVIDER !== true;
    case "identity":
      return env.MOCK_NIN_PROVIDER !== true && env.NIN_PROVIDER !== "disabled";
    case "payout":
      return env.AUTOMATED_COMMERCE_WRITES_ENABLED === true && env.PAYOUT_TRANSFERS_ENABLED === true;
  }
}

function certificationForTarget(
  runs: readonly ProviderCertificationRun[],
  target: ProviderCertificationTarget,
): OperationalClosureInput["targets"][number]["certification"] {
  const run = runs.find((candidate) => targetsEqual(candidate.target, target));
  if (!run) return null;
  return {
    id: run.id,
    target: {
      ...run.target,
      callbackUrl: safeCallbackUrl(run.target.callbackUrl),
    },
    status: run.status,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    expiresAt: run.expiresAt ?? null,
    revokedAt: run.revokedAt ?? null,
    reviewedBy: `${run.initiatedBy.actorType}:${run.initiatedBy.actorId}`,
    sourceReference: run.id,
    checks: run.checks.map((check) => ({
      name: check.name,
      status: check.status,
      observedAt: check.observedAt,
    })),
  };
}

function targetsEqual(left: ProviderCertificationTarget, right: ProviderCertificationTarget): boolean {
  return left.environment === right.environment
    && left.capability === right.capability
    && left.provider === right.provider
    && left.adapterVersion === right.adapterVersion
    && left.credentialVersion === right.credentialVersion
    && (left.callbackUrl ?? null) === (right.callbackUrl ?? null);
}

function safeCallbackUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}
