import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_RESPONSE_REGISTRATION_SCHEMA_VERSION = "neo-domain-response-registration-v1" as const;
export const DOMAIN_RESPONSE_COMPOSITION_VERSION = "neo-domain-response-composition-v1" as const;

export type DomainResponseGrounding<TGoal, TFact, TBlocker, TPolicy, TTransition> = {
  goals: readonly TGoal[];
  facts: readonly TFact[];
  blockers: readonly TBlocker[];
  policies: readonly TPolicy[];
  transitions: readonly TTransition[];
};

export type DomainResponseShape<TPurpose, TFact> = {
  purpose: TPurpose;
  groundedFacts: readonly TFact[];
};

export type DomainResponseRegistration<
  TDomain extends string,
  TPurpose extends string,
  TRequests extends Record<string, object>,
  TFact,
  TResponse extends DomainResponseShape<TPurpose, TFact>,
> = {
  schemaVersion: typeof DOMAIN_RESPONSE_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  responseVersion: VersionedContractId;
  renderers: {
    [K in keyof TRequests]: {
      purposes: readonly TPurpose[];
      render(input: TRequests[K]): TResponse;
    };
  };
};

export type DomainResponseComposition<
  TDomain extends string,
  TRenderer extends string,
  TGoal,
  TFact,
  TBlocker,
  TPolicy,
  TTransition,
  TResponse,
> = {
  version: typeof DOMAIN_RESPONSE_COMPOSITION_VERSION;
  domain: TDomain;
  responseVersion: VersionedContractId;
  renderer: TRenderer;
  grounding: DomainResponseGrounding<TGoal, TFact, TBlocker, TPolicy, TTransition>;
  response: TResponse;
};

export class PlatformDomainResponseError extends Error {
  constructor(
    public readonly code: "invalid_registration" | "duplicate_purpose" | "unknown_domain" | "unknown_renderer" | "purpose_mismatch" | "ungrounded_response",
    message: string,
  ) {
    super(message);
    this.name = "PlatformDomainResponseError";
  }
}

export function defineDomainResponseRegistration<
  const TDomain extends string,
  const TPurpose extends string,
  const TRequests extends Record<string, object>,
  TFact,
  TResponse extends DomainResponseShape<TPurpose, TFact>,
>(registration: DomainResponseRegistration<TDomain, TPurpose, TRequests, TFact, TResponse>): DomainResponseRegistration<TDomain, TPurpose, TRequests, TFact, TResponse> {
  if (!registration.domain.trim() || !isVersionedIdentifier(registration.responseVersion)) {
    throw new PlatformDomainResponseError("invalid_registration", "Response domain and version must be stable identifiers.");
  }
  const ownedPurposes = new Set<TPurpose>();
  for (const [renderer, definition] of Object.entries(registration.renderers)) {
    if (definition.purposes.length === 0) {
      throw new PlatformDomainResponseError("invalid_registration", `Response renderer ${renderer} must own at least one purpose.`);
    }
    for (const purpose of definition.purposes) {
      if (ownedPurposes.has(purpose)) {
        throw new PlatformDomainResponseError("duplicate_purpose", `Response purpose ${purpose} has more than one renderer.`);
      }
      ownedPurposes.add(purpose);
    }
  }
  return registration;
}

export function composeDomainResponse<
  TDomain extends string,
  TPurpose extends string,
  TRequests extends Record<string, object>,
  TFact,
  TResponse extends DomainResponseShape<TPurpose, TFact>,
  TGoal,
  TBlocker,
  TPolicy,
  TTransition,
  TRenderer extends Extract<keyof TRequests, string>,
>(
  registration: DomainResponseRegistration<TDomain, TPurpose, TRequests, TFact, TResponse>,
  domain: string,
  renderer: TRenderer,
  input: TRequests[TRenderer],
  grounding?: Partial<DomainResponseGrounding<TGoal, TFact, TBlocker, TPolicy, TTransition>>,
): DomainResponseComposition<TDomain, TRenderer, TGoal, TFact, TBlocker, TPolicy, TTransition, TResponse> {
  if (registration.domain !== domain) {
    throw new PlatformDomainResponseError("unknown_domain", `Response domain ${registration.domain} cannot compose ${domain}.`);
  }
  const definition = registration.renderers[renderer];
  if (!definition) {
    throw new PlatformDomainResponseError("unknown_renderer", `Response renderer ${renderer} is not registered for ${domain}.`);
  }
  const response = definition.render(input);
  if (!definition.purposes.includes(response.purpose)) {
    throw new PlatformDomainResponseError("purpose_mismatch", `Renderer ${renderer} returned unregistered purpose ${response.purpose}.`);
  }
  const facts = [...(grounding?.facts ?? []), ...response.groundedFacts];
  const blockers = [...(grounding?.blockers ?? [])];
  const policies = [...(grounding?.policies ?? [])];
  const transitions = [...(grounding?.transitions ?? [])];
  const goals = [...(grounding?.goals ?? [])];
  if (facts.length + blockers.length + policies.length + transitions.length === 0) {
    throw new PlatformDomainResponseError("ungrounded_response", `Renderer ${renderer} produced no grounded evidence.`);
  }
  return {
    version: DOMAIN_RESPONSE_COMPOSITION_VERSION,
    domain: registration.domain,
    responseVersion: registration.responseVersion,
    renderer,
    grounding: { goals, facts, blockers, policies, transitions },
    response,
  };
}

function isVersionedIdentifier(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value);
}
