import type { DomainToolRegistration, VersionedContractId } from "./domain-tools";
import { negotiateDomainContract, type DomainCompatibilityRegistration } from "./domain-versioning";

export const DOMAIN_CONVERSATION_CONTRACT_SCHEMA_VERSION = "neo-domain-conversation-contract-v1" as const;
export const DOMAIN_SESSION_ENVELOPE_SCHEMA_VERSION = "neo-domain-session-envelope-v1" as const;

export type DomainPlannerDecision<
  TIntent,
  TEntities extends object,
  TStateChange,
  TToolName extends string,
> = {
  intents: TIntent[];
  entities: TEntities;
  proposedStateChanges: TStateChange[];
  requiredTools: TToolName[];
  missingInformation: string[];
  requiresConfirmation: boolean;
  confirmationProvided: boolean;
  responsePlan: string;
};

export type DomainSessionEnvelope<TDomain extends string, TState extends object> = {
  schemaVersion: typeof DOMAIN_SESSION_ENVELOPE_SCHEMA_VERSION;
  domain: TDomain;
  domainAdapterVersion: VersionedContractId;
  stateSchemaVersion: VersionedContractId;
  state: TState;
};

export type DomainConversationContract<
  TDomain extends string,
  TState extends object,
  TDecision,
  TStateUpdate,
> = {
  schemaVersion: typeof DOMAIN_CONVERSATION_CONTRACT_SCHEMA_VERSION;
  domain: TDomain;
  adapterVersion: VersionedContractId;
  plannerContractVersion: VersionedContractId;
  stateSchemaVersion: VersionedContractId;
  createState(now: string): TState;
  reduceDecision(current: TState | undefined, decision: TDecision, now: string): TState;
  synchronizeState(state: TState, update: TStateUpdate): TState;
};

export class PlatformConversationContractError extends Error {
  constructor(
    public readonly code: "invalid_contract" | "domain_mismatch" | "unknown_tool",
    message: string,
  ) {
    super(message);
    this.name = "PlatformConversationContractError";
  }
}

export function defineDomainConversationContract<
  const TDomain extends string,
  TState extends object,
  TDecision,
  TStateUpdate,
>(contract: DomainConversationContract<TDomain, TState, TDecision, TStateUpdate>): DomainConversationContract<TDomain, TState, TDecision, TStateUpdate> {
  if (!contract.domain.trim()) {
    throw new PlatformConversationContractError("invalid_contract", "Conversation domain must be non-empty.");
  }
  assertVersion("adapterVersion", contract.adapterVersion);
  assertVersion("plannerContractVersion", contract.plannerContractVersion);
  assertVersion("stateSchemaVersion", contract.stateSchemaVersion);
  return contract;
}

export function createDomainSessionState<
  TDomain extends string,
  TState extends object,
  TDecision,
  TStateUpdate,
>(
  contract: DomainConversationContract<TDomain, TState, TDecision, TStateUpdate>,
  now: string,
): TState {
  return contract.createState(now);
}

export function applyDomainPlannerDecision<
  TDomain extends string,
  TState extends object,
  TDecision,
  TStateUpdate,
>(
  contract: DomainConversationContract<TDomain, TState, TDecision, TStateUpdate>,
  current: TState | undefined,
  decision: TDecision,
  now: string,
): TState {
  return contract.reduceDecision(current, decision, now);
}

export function synchronizeDomainSessionState<
  TDomain extends string,
  TState extends object,
  TDecision,
  TStateUpdate,
>(
  contract: DomainConversationContract<TDomain, TState, TDecision, TStateUpdate>,
  state: TState,
  update: TStateUpdate,
): TState {
  return contract.synchronizeState(state, update);
}

export function createDomainSessionEnvelope<
  TDomain extends string,
  TState extends object,
  TDecision,
  TStateUpdate,
>(
  contract: DomainConversationContract<TDomain, TState, TDecision, TStateUpdate>,
  state: TState,
): DomainSessionEnvelope<TDomain, TState> {
  return {
    schemaVersion: DOMAIN_SESSION_ENVELOPE_SCHEMA_VERSION,
    domain: contract.domain,
    domainAdapterVersion: contract.adapterVersion,
    stateSchemaVersion: contract.stateSchemaVersion,
    state: structuredClone(state),
  };
}

export function readDomainSessionEnvelope<
  TDomain extends string,
  TState extends object,
  TDecision,
  TStateUpdate,
>(
  contract: DomainConversationContract<TDomain, TState, TDecision, TStateUpdate>,
  envelope: DomainSessionEnvelope<string, TState>,
  compatibility?: DomainCompatibilityRegistration<TDomain, TState>,
): TState {
  if (envelope.domain !== contract.domain || envelope.domainAdapterVersion !== contract.adapterVersion) {
    throw new PlatformConversationContractError(
      "domain_mismatch",
      `Session envelope does not match ${contract.domain}:${contract.stateSchemaVersion}.`,
    );
  }
  if (envelope.stateSchemaVersion !== contract.stateSchemaVersion) {
    if (!compatibility || compatibility.currentVersion !== contract.stateSchemaVersion) {
      throw new PlatformConversationContractError("domain_mismatch", `Session state ${envelope.stateSchemaVersion} is unsupported by ${contract.stateSchemaVersion}.`);
    }
    return negotiateDomainContract(compatibility, {
      domain: envelope.domain,
      version: envelope.stateSchemaVersion,
      payload: envelope.state,
    }).payload;
  }
  return structuredClone(envelope.state);
}

export function validateDomainToolExecution<
  TDomain extends string,
  TToolName extends string,
  TAuthorization extends string,
  TConfirmation extends string,
  TIdempotency extends string,
>(
  registration: DomainToolRegistration<TDomain, TToolName, TAuthorization, TConfirmation, TIdempotency>,
  required: TToolName[],
  executed: TToolName[],
): { required: TToolName[]; executed: TToolName[]; missing: TToolName[] } {
  const requiredUnique = unique(required);
  const executedUnique = unique(executed);
  for (const tool of [...requiredUnique, ...executedUnique]) {
    if (!registration.tools[tool]) {
      throw new PlatformConversationContractError(
        "unknown_tool",
        `Tool ${tool} is not registered for domain ${registration.domain}.`,
      );
    }
  }
  return {
    required: requiredUnique,
    executed: executedUnique,
    missing: requiredUnique.filter((tool) => !executedUnique.includes(tool)),
  };
}

function assertVersion(field: string, version: string): asserts version is VersionedContractId {
  if (!/^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(version)) {
    throw new PlatformConversationContractError(
      "invalid_contract",
      `${field} must be a stable versioned contract identifier.`,
    );
  }
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
