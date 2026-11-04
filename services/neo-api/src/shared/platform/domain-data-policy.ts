import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_DATA_POLICY_REGISTRATION_VERSION = "neo-domain-data-policy-registration-v1" as const;

export type DomainRetentionRule = {
  category: string;
  retainForDays: number;
  legalBasis: string;
};

export type DomainDataPolicyRegistration<TDomain extends string, TPayload> = {
  schemaVersion: typeof DOMAIN_DATA_POLICY_REGISTRATION_VERSION;
  domain: TDomain;
  policyVersion: VersionedContractId;
  sensitiveFields: readonly string[];
  retention: readonly DomainRetentionRule[];
  redact(payload: TPayload): unknown;
};

export class PlatformDomainDataPolicyError extends Error {
  constructor(public readonly code: "invalid_registration" | "domain_mismatch" | "redaction_failed", message: string) {
    super(message);
    this.name = "PlatformDomainDataPolicyError";
  }
}

export function defineDomainDataPolicy<const TDomain extends string, TPayload>(
  registration: DomainDataPolicyRegistration<TDomain, TPayload>,
): DomainDataPolicyRegistration<TDomain, TPayload> {
  if (!registration.domain.trim() || !isVersion(registration.policyVersion) || registration.sensitiveFields.some((field) => !field.trim())
    || registration.retention.some((rule) => !rule.category.trim() || !rule.legalBasis.trim() || !Number.isInteger(rule.retainForDays) || rule.retainForDays < 0)) {
    throw new PlatformDomainDataPolicyError("invalid_registration", "Data policy requires stable domain/version identifiers and explicit retention rules.");
  }
  return registration;
}

export function applyDomainRedaction<TDomain extends string, TPayload>(
  registration: DomainDataPolicyRegistration<TDomain, TPayload>,
  domain: string,
  payload: TPayload,
): unknown {
  if (domain !== registration.domain) throw new PlatformDomainDataPolicyError("domain_mismatch", `Data policy ${registration.domain} cannot redact ${domain}.`);
  const original = structuredClone(payload);
  const redacted = registration.redact(original);
  if (redacted === payload) throw new PlatformDomainDataPolicyError("redaction_failed", "Domain redaction must return a detached value.");
  for (const path of registration.sensitiveFields) {
    const before = valueAtPath(payload, path);
    const after = valueAtPath(redacted, path);
    if (before !== undefined && canonicalJson(before) === canonicalJson(after)) {
      throw new PlatformDomainDataPolicyError("redaction_failed", `Sensitive field ${path} was retained without transformation.`);
    }
  }
  return structuredClone(redacted);
}

export function retentionDeadline<TDomain extends string, TPayload>(
  registration: DomainDataPolicyRegistration<TDomain, TPayload>,
  category: string,
  createdAt: string,
): string {
  const rule = registration.retention.find((candidate) => candidate.category === category);
  if (!rule) throw new PlatformDomainDataPolicyError("invalid_registration", `No retention rule is registered for ${category}.`);
  return new Date(Date.parse(createdAt) + rule.retainForDays * 86_400_000).toISOString();
}

function valueAtPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => current && typeof current === "object" && !Array.isArray(current)
    ? (current as Record<string, unknown>)[key] : undefined, value);
}

function canonicalJson(value: unknown): string { return JSON.stringify(value); }
function isVersion(value: string): value is VersionedContractId { return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value); }
