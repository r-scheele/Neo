import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_PROVIDER_REGISTRATION_SCHEMA_VERSION = "neo-domain-provider-registration-v1" as const;
export const DOMAIN_COMMAND_ENVELOPE_VERSION = "neo-domain-command-envelope-v1" as const;
export const DOMAIN_EVENT_ENVELOPE_VERSION = "neo-domain-event-envelope-v1" as const;

export type ProviderState = "live" | "sandbox" | "test" | "disabled";

export type DomainCommandEnvelope<TDomain extends string, TCommand extends string, TPayload> = {
  version: typeof DOMAIN_COMMAND_ENVELOPE_VERSION;
  tenantId: string;
  domain: TDomain;
  contractVersion: VersionedContractId;
  command: TCommand;
  idempotencyKey: string;
  traceId: string;
  payload: TPayload;
};

export type DomainEventEnvelope<TDomain extends string, TEvent extends string, TPayload> = {
  version: typeof DOMAIN_EVENT_ENVELOPE_VERSION;
  tenantId: string;
  domain: TDomain;
  contractVersion: VersionedContractId;
  event: TEvent;
  providerEventId: string;
  traceId: string;
  payload: TPayload;
};

export type DomainProviderRegistration<
  TDomain extends string,
  TCommand extends string,
  TEvent extends string,
  TCommandPayload,
  TEventPayload,
  TCommandResult,
  TEventResult,
> = {
  schemaVersion: typeof DOMAIN_PROVIDER_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  commandVersion: VersionedContractId;
  eventVersion: VersionedContractId;
  commands: Record<TCommand, (payload: TCommandPayload, state: Exclude<ProviderState, "disabled">) => Promise<TCommandResult>>;
  events: Record<TEvent, (payload: TEventPayload) => TEventResult>;
};

export class PlatformDomainProviderError extends Error {
  constructor(public readonly code: "invalid_registration" | "domain_mismatch" | "unknown_command" | "unknown_event" | "provider_disabled" | "replay_forbidden", message: string) {
    super(message);
    this.name = "PlatformDomainProviderError";
  }
}

export function defineDomainProviderRegistration<
  const TDomain extends string,
  const TCommand extends string,
  const TEvent extends string,
  TCommandPayload,
  TEventPayload,
  TCommandResult,
  TEventResult,
>(registration: DomainProviderRegistration<TDomain, TCommand, TEvent, TCommandPayload, TEventPayload, TCommandResult, TEventResult>) {
  if (!registration.domain.trim() || !isVersion(registration.commandVersion) || !isVersion(registration.eventVersion)) {
    throw new PlatformDomainProviderError("invalid_registration", "Provider registration requires stable domain and contract versions.");
  }
  return registration;
}

export function createDomainCommand<TDomain extends string, TCommand extends string, TPayload>(input: Omit<DomainCommandEnvelope<TDomain, TCommand, TPayload>, "version">): DomainCommandEnvelope<TDomain, TCommand, TPayload> {
  if (![input.tenantId, input.domain, input.idempotencyKey, input.traceId].every((value) => value.trim()) || !isVersion(input.contractVersion)) {
    throw new PlatformDomainProviderError("invalid_registration", "Durable command scope, version, idempotency, and trace are required.");
  }
  return { version: DOMAIN_COMMAND_ENVELOPE_VERSION, ...input, payload: structuredClone(input.payload) };
}

export async function deliverDomainCommand<
  TDomain extends string, TCommand extends string, TEvent extends string, TCommandPayload, TEventPayload, TCommandResult, TEventResult,
>(
  registration: DomainProviderRegistration<TDomain, TCommand, TEvent, TCommandPayload, TEventPayload, TCommandResult, TEventResult>,
  envelope: DomainCommandEnvelope<TDomain, TCommand, TCommandPayload>,
  options: { providerState: ProviderState; replay: boolean },
): Promise<TCommandResult> {
  assertDomainAndVersion(registration.domain, registration.commandVersion, envelope.domain, envelope.contractVersion);
  if (options.replay) throw new PlatformDomainProviderError("replay_forbidden", "Provider delivery is forbidden during replay.");
  if (options.providerState === "disabled") throw new PlatformDomainProviderError("provider_disabled", "Provider delivery is disabled.");
  const handler = registration.commands[envelope.command];
  if (!handler) throw new PlatformDomainProviderError("unknown_command", `Command ${envelope.command} is not registered.`);
  return handler(structuredClone(envelope.payload), options.providerState);
}

export function interpretDomainEvent<
  TDomain extends string, TCommand extends string, TEvent extends string, TCommandPayload, TEventPayload, TCommandResult, TEventResult,
>(
  registration: DomainProviderRegistration<TDomain, TCommand, TEvent, TCommandPayload, TEventPayload, TCommandResult, TEventResult>,
  envelope: DomainEventEnvelope<TDomain, TEvent, TEventPayload>,
): TEventResult {
  assertDomainAndVersion(registration.domain, registration.eventVersion, envelope.domain, envelope.contractVersion);
  const handler = registration.events[envelope.event];
  if (!handler) throw new PlatformDomainProviderError("unknown_event", `Event ${envelope.event} is not registered.`);
  return handler(structuredClone(envelope.payload));
}

function assertDomainAndVersion(expectedDomain: string, expectedVersion: string, domain: string, version: string): void {
  if (expectedDomain !== domain || expectedVersion !== version) {
    throw new PlatformDomainProviderError("domain_mismatch", "Provider envelope does not match its registered domain contract.");
  }
}

function isVersion(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value);
}
