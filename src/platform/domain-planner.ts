import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_PLANNER_REGISTRATION_VERSION = "neo-domain-planner-registration-v1" as const;

export type DomainPlannerProvider<TRequest, TOutput> = {
  name: string;
  execute(request: TRequest): Promise<TOutput>;
};

export type DomainPlannerRegistration<TDomain extends string, TTurn, TRequest, TOutput, TDecision> = {
  schemaVersion: typeof DOMAIN_PLANNER_REGISTRATION_VERSION;
  domain: TDomain;
  contractVersion: VersionedContractId;
  promptVersion: VersionedContractId;
  responseSchemaVersion: VersionedContractId;
  createRequest(turn: TTurn): TRequest;
  decode(output: TOutput): TDecision;
};

export class PlatformDomainPlannerError extends Error {
  constructor(public readonly code: "invalid_registration" | "domain_mismatch" | "invalid_output", message: string) {
    super(message);
    this.name = "PlatformDomainPlannerError";
  }
}

export function defineDomainPlanner<const TDomain extends string, TTurn, TRequest, TOutput, TDecision>(
  registration: DomainPlannerRegistration<TDomain, TTurn, TRequest, TOutput, TDecision>,
): DomainPlannerRegistration<TDomain, TTurn, TRequest, TOutput, TDecision> {
  if (!registration.domain.trim() || !isVersion(registration.contractVersion) || !isVersion(registration.promptVersion) || !isVersion(registration.responseSchemaVersion)) {
    throw new PlatformDomainPlannerError("invalid_registration", "Planner registration requires domain-owned contract, prompt, and response-schema versions.");
  }
  return registration;
}

export async function runDomainPlanner<TDomain extends string, TTurn, TRequest, TOutput, TDecision>(
  registration: DomainPlannerRegistration<TDomain, TTurn, TRequest, TOutput, TDecision>,
  provider: DomainPlannerProvider<TRequest, TOutput>,
  input: { domain: string; turn: TTurn },
): Promise<{ domain: TDomain; provider: string; contractVersion: VersionedContractId; promptVersion: VersionedContractId; responseSchemaVersion: VersionedContractId; decision: TDecision }> {
  if (input.domain !== registration.domain) throw new PlatformDomainPlannerError("domain_mismatch", `Planner ${registration.domain} cannot plan ${input.domain}.`);
  let decision: TDecision;
  try {
    decision = registration.decode(await provider.execute(registration.createRequest(structuredClone(input.turn))));
  } catch (error) {
    if (error instanceof PlatformDomainPlannerError) throw error;
    throw new PlatformDomainPlannerError("invalid_output", error instanceof Error ? error.message : "Domain planner output is invalid.");
  }
  return { domain: registration.domain, provider: provider.name, contractVersion: registration.contractVersion, promptVersion: registration.promptVersion, responseSchemaVersion: registration.responseSchemaVersion, decision: structuredClone(decision) };
}

function isVersion(value: string): value is VersionedContractId { return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value); }
