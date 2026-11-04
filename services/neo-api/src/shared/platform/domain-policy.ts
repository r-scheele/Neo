import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_POLICY_REGISTRATION_SCHEMA_VERSION = "neo-domain-policy-registration-v1" as const;
export const PLATFORM_EXECUTION_BINDING_VERSION = "neo-platform-execution-binding-v1" as const;

export type PlatformExecutionBinding = {
  version: typeof PLATFORM_EXECUTION_BINDING_VERSION;
  domain: string;
  actorId: string;
  subjectId: string;
  idempotencyKey: string;
  sessionId?: string;
  decisionId?: string;
  actionId?: string;
  confirmationEventId?: string;
};

export type PlatformBindingRequirement = {
  domain: string;
  actorMustMatchSubject: boolean;
  sessionRequired: boolean;
  confirmationRequired: boolean;
  actionRequired: boolean;
  idempotencyKey?: string;
};

export type PlatformPolicyDecision =
  | { allowed: true }
  | { allowed: false; code: "domain_mismatch" | "actor_missing" | "subject_mismatch" | "session_missing" | "confirmation_missing" | "action_missing" | "idempotency_mismatch" };

export type DomainPolicyRegistration<
  TDomain extends string,
  TPolicyName extends string,
  TInput,
  TDecision,
> = {
  schemaVersion: typeof DOMAIN_POLICY_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  policyVersion: VersionedContractId;
  policies: Record<TPolicyName, (input: TInput) => TDecision>;
};

export class PlatformPolicyError extends Error {
  constructor(
    public readonly code: "invalid_registration" | "unknown_policy" | "domain_mismatch",
    message: string,
  ) {
    super(message);
    this.name = "PlatformPolicyError";
  }
}

export function defineDomainPolicyRegistration<
  const TDomain extends string,
  const TPolicyName extends string,
  TInput,
  TDecision,
>(registration: DomainPolicyRegistration<TDomain, TPolicyName, TInput, TDecision>): DomainPolicyRegistration<TDomain, TPolicyName, TInput, TDecision> {
  if (!registration.domain.trim() || !/^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(registration.policyVersion)) {
    throw new PlatformPolicyError("invalid_registration", "Policy domain and version must be stable identifiers.");
  }
  return registration;
}

export function evaluateDomainPolicy<
  TDomain extends string,
  TPolicyName extends string,
  TInput,
  TDecision,
>(
  registration: DomainPolicyRegistration<TDomain, TPolicyName, TInput, TDecision>,
  domain: string,
  policy: TPolicyName,
  input: TInput,
): TDecision {
  if (registration.domain !== domain) {
    throw new PlatformPolicyError("domain_mismatch", `${registration.domain} policy cannot evaluate ${domain}.`);
  }
  const handler = registration.policies[policy];
  if (!handler) throw new PlatformPolicyError("unknown_policy", `Policy ${policy} is not registered for ${domain}.`);
  return handler(input);
}

export function validatePlatformExecutionBinding(
  binding: PlatformExecutionBinding,
  requirement: PlatformBindingRequirement,
): PlatformPolicyDecision {
  if (binding.domain !== requirement.domain) return { allowed: false, code: "domain_mismatch" };
  if (!binding.actorId.trim() || !binding.idempotencyKey.trim()) return { allowed: false, code: "actor_missing" };
  if (requirement.actorMustMatchSubject && binding.actorId !== binding.subjectId) {
    return { allowed: false, code: "subject_mismatch" };
  }
  if (requirement.sessionRequired && !binding.sessionId?.trim()) return { allowed: false, code: "session_missing" };
  if (requirement.confirmationRequired && !binding.confirmationEventId?.trim()) {
    return { allowed: false, code: "confirmation_missing" };
  }
  if (requirement.actionRequired && !binding.actionId?.trim()) return { allowed: false, code: "action_missing" };
  if (requirement.idempotencyKey !== undefined && binding.idempotencyKey !== requirement.idempotencyKey) {
    return { allowed: false, code: "idempotency_mismatch" };
  }
  return { allowed: true };
}
