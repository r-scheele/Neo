import type { DomainRuntimeIdentity } from "./domain-runtime";
import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_MODULE_REGISTRATION_VERSION = "neo-domain-module-registration-v1" as const;
export const PLATFORM_TURN_ENVELOPE_VERSION = "neo-platform-turn-envelope-v1" as const;
export const PLATFORM_TURN_RESULT_VERSION = "neo-platform-turn-result-v1" as const;

export type PlatformTurnEnvelope<TPayload = unknown> = {
  version: typeof PLATFORM_TURN_ENVELOPE_VERSION;
  tenantId: string;
  domain: string;
  channel: string;
  actorId: string;
  sessionId?: string;
  eventId: string;
  occurredAt: string;
  contractVersion: VersionedContractId;
  payload: TPayload;
};

export type PlatformTurnResult<TPayload = unknown> = {
  version: typeof PLATFORM_TURN_RESULT_VERSION;
  domain: string;
  contractVersion: VersionedContractId;
  outcome: string;
  payload: TPayload;
};

export type DomainModuleRegistration<TInput = unknown, TOutput = unknown> = {
  schemaVersion: typeof DOMAIN_MODULE_REGISTRATION_VERSION;
  domain: string;
  adapterVersion: VersionedContractId;
  turnContractVersion: VersionedContractId;
  runtime: DomainRuntimeIdentity;
  handleTurn(envelope: PlatformTurnEnvelope<TInput>): Promise<PlatformTurnResult<TOutput>>;
};

export type PlatformCompositionRoot = ReadonlyMap<string, DomainModuleRegistration>;

export class PlatformDomainModuleError extends Error {
  constructor(public readonly code: "invalid_registration" | "duplicate_domain" | "unknown_domain" | "binding_mismatch", message: string) {
    super(message);
    this.name = "PlatformDomainModuleError";
  }
}

export function defineDomainModule<TInput, TOutput>(registration: DomainModuleRegistration<TInput, TOutput>): DomainModuleRegistration<TInput, TOutput> {
  if (!registration.domain.trim() || registration.runtime.domain !== registration.domain || registration.runtime.adapterVersion !== registration.adapterVersion
    || !isVersion(registration.adapterVersion) || !isVersion(registration.turnContractVersion)) {
    throw new PlatformDomainModuleError("invalid_registration", "Domain module identity must match its runtime and versioned turn contract.");
  }
  return registration;
}

export function createPlatformCompositionRoot(...modules: DomainModuleRegistration[]): PlatformCompositionRoot {
  const directory = new Map<string, DomainModuleRegistration>();
  for (const module of modules) {
    if (directory.has(module.domain)) throw new PlatformDomainModuleError("duplicate_domain", `Domain ${module.domain} is registered more than once.`);
    directory.set(module.domain, module);
  }
  return directory;
}

export async function executePlatformTurn<TInput, TOutput>(
  root: PlatformCompositionRoot,
  envelope: PlatformTurnEnvelope<TInput>,
): Promise<PlatformTurnResult<TOutput>> {
  assertTurnEnvelope(envelope);
  const module = root.get(envelope.domain);
  if (!module) throw new PlatformDomainModuleError("unknown_domain", `No module is registered for ${envelope.domain}.`);
  if (module.turnContractVersion !== envelope.contractVersion) {
    throw new PlatformDomainModuleError("binding_mismatch", `Turn contract ${envelope.contractVersion} does not match ${module.turnContractVersion}.`);
  }
  const result = await module.handleTurn(structuredClone(envelope));
  if (result.domain !== module.domain || result.contractVersion !== module.turnContractVersion) {
    throw new PlatformDomainModuleError("binding_mismatch", "Domain turn result changed its registered domain or contract binding.");
  }
  return structuredClone(result) as PlatformTurnResult<TOutput>;
}

function assertTurnEnvelope(envelope: PlatformTurnEnvelope): void {
  if (envelope.version !== PLATFORM_TURN_ENVELOPE_VERSION || ![envelope.tenantId, envelope.domain, envelope.channel, envelope.actorId, envelope.eventId, envelope.occurredAt].every((value) => value.trim())
    || !isVersion(envelope.contractVersion)) {
    throw new PlatformDomainModuleError("binding_mismatch", "Platform turn requires an exact tenant, domain, channel, actor, event, time, and contract binding.");
  }
}

function isVersion(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value);
}
