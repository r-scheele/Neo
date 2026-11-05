import type { DomainToolRegistration, VersionedContractId } from "./domain-tools";

export const DOMAIN_RUNTIME_REGISTRATION_SCHEMA_VERSION = "neo-domain-runtime-registration-v1" as const;

export type DomainCapabilityContracts = {
  planner: object;
  goals: object;
  context: object;
  workflow: object;
  policy: object;
  responses: object;
  replay: object;
  persistence: object;
  telemetry: object;
  evaluation: object;
};

export type VersionedDomainCapability<TContract extends object> = {
  version: VersionedContractId;
  contract: TContract;
};

export type VersionedDomainCapabilities<TContracts extends DomainCapabilityContracts> = {
  planner: VersionedDomainCapability<TContracts["planner"]>;
  goals: VersionedDomainCapability<TContracts["goals"]>;
  context: VersionedDomainCapability<TContracts["context"]>;
  workflow: VersionedDomainCapability<TContracts["workflow"]>;
  policy: VersionedDomainCapability<TContracts["policy"]>;
  responses: VersionedDomainCapability<TContracts["responses"]>;
  replay: VersionedDomainCapability<TContracts["replay"]>;
  persistence: VersionedDomainCapability<TContracts["persistence"]>;
  telemetry: VersionedDomainCapability<TContracts["telemetry"]>;
  evaluation: VersionedDomainCapability<TContracts["evaluation"]>;
};

export type DomainRuntimeOperation<TInput, TOutput> = {
  execute(input: TInput): Promise<TOutput>;
};

export type DomainRuntimeRegistration<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TContracts extends DomainCapabilityContracts,
  TReadInput,
  TReadOutput,
  TActionInput,
  TActionOutput,
> = {
  schemaVersion: typeof DOMAIN_RUNTIME_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  adapterVersion: VersionedContractId;
  tools: DomainToolRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency>;
  capabilities: VersionedDomainCapabilities<TContracts>;
  reads: DomainRuntimeOperation<TReadInput, TReadOutput>;
  actions: DomainRuntimeOperation<TActionInput, TActionOutput>;
};

export type DomainRuntimeIdentity = {
  schemaVersion: typeof DOMAIN_RUNTIME_REGISTRATION_SCHEMA_VERSION;
  domain: string;
  adapterVersion: VersionedContractId;
};

export class PlatformDomainRuntimeError extends Error {
  constructor(
    public readonly code: "invalid_registration" | "duplicate_domain" | "unknown_domain",
    message: string,
  ) {
    super(message);
    this.name = "PlatformDomainRuntimeError";
  }
}

export function defineDomainRuntimeRegistration<
  const TDomain extends string,
  const TToolName extends string,
  const TAuthorization extends string,
  const TConfirmation extends string,
  const TIdempotency extends string,
  const TContracts extends DomainCapabilityContracts,
  TReadInput,
  TReadOutput,
  TActionInput,
  TActionOutput,
>(registration: DomainRuntimeRegistration<
  TDomain,
  TToolName,
  TAuthorization,
  TConfirmation,
  TIdempotency,
  TContracts,
  TReadInput,
  TReadOutput,
  TActionInput,
  TActionOutput
>): DomainRuntimeRegistration<
  TDomain,
  TToolName,
  TAuthorization,
  TConfirmation,
  TIdempotency,
  TContracts,
  TReadInput,
  TReadOutput,
  TActionInput,
  TActionOutput
> {
  if (!registration.domain.trim() || registration.tools.domain !== registration.domain) {
    throw new PlatformDomainRuntimeError(
      "invalid_registration",
      "Domain runtime and tool registration domains must be non-empty and identical.",
    );
  }
  assertVersion("adapter", registration.adapterVersion);
  for (const [capability, definition] of Object.entries(registration.capabilities)) {
    assertVersion(capability, definition.version);
  }
  return registration;
}

export function defineDomainRuntimeDirectory<const TRegistrations extends readonly DomainRuntimeIdentity[]>(
  ...registrations: TRegistrations
): TRegistrations {
  const domains = new Set<string>();
  for (const registration of registrations) {
    if (domains.has(registration.domain)) {
      throw new PlatformDomainRuntimeError("duplicate_domain", `Domain ${registration.domain} is registered more than once.`);
    }
    domains.add(registration.domain);
  }
  return Object.freeze([...registrations]) as TRegistrations;
}

export function resolveDomainRuntime(
  directory: readonly DomainRuntimeIdentity[],
  domain: string,
): DomainRuntimeIdentity {
  const registration = directory.find((candidate) => candidate.domain === domain);
  if (!registration) {
    throw new PlatformDomainRuntimeError("unknown_domain", `No runtime is registered for domain ${domain}.`);
  }
  return registration;
}

export async function dispatchDomainRead<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TContracts extends DomainCapabilityContracts,
  TReadInput,
  TReadOutput,
  TActionInput,
  TActionOutput,
>(
  registration: DomainRuntimeRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TContracts, TReadInput, TReadOutput, TActionInput, TActionOutput>,
  domain: string,
  input: TReadInput,
): Promise<TReadOutput> {
  assertRequestedDomain(registration, domain);
  return registration.reads.execute(input);
}

export async function dispatchDomainAction<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
  TContracts extends DomainCapabilityContracts,
  TReadInput,
  TReadOutput,
  TActionInput,
  TActionOutput,
>(
  registration: DomainRuntimeRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency, TContracts, TReadInput, TReadOutput, TActionInput, TActionOutput>,
  domain: string,
  input: TActionInput,
): Promise<TActionOutput> {
  assertRequestedDomain(registration, domain);
  return registration.actions.execute(input);
}

function assertRequestedDomain(registration: DomainRuntimeIdentity, domain: string): void {
  if (registration.domain !== domain) {
    throw new PlatformDomainRuntimeError("unknown_domain", `Runtime ${registration.domain} cannot execute domain ${domain}.`);
  }
}

function assertVersion(capability: string, version: string): asserts version is VersionedContractId {
  if (!/^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(version)) {
    throw new PlatformDomainRuntimeError(
      "invalid_registration",
      `${capability} contract version ${version} is not a valid versioned identifier.`,
    );
  }
}
