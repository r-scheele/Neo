import type { AppDatabase } from "../db";
import type { InboxEvent, OutboxCommand } from "../durable-queue";
import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_QUEUE_REGISTRATION_VERSION = "neo-domain-queue-registration-v1" as const;

export type DomainQueueRegistration = {
  schemaVersion: typeof DOMAIN_QUEUE_REGISTRATION_VERSION;
  domain: string;
  eventContractVersion: VersionedContractId;
  commandContractVersion: VersionedContractId;
  /** A newer version of one command. This worker runs both. An older worker refuses the newer one before its handler starts. */
  newerCommandContracts?: Partial<Record<string, VersionedContractId>>;
  inbox: Record<string, (db: AppDatabase, event: InboxEvent<unknown, string>) => Promise<unknown>>;
  outbox: Record<string, (db: AppDatabase, command: OutboxCommand<unknown, string>) => Promise<unknown>>;
  reconciliation?: Record<string, (db: AppDatabase, command: OutboxCommand<unknown, string>, providerReference: string) => Promise<boolean>>;
};

export type DomainQueueDirectory = ReadonlyMap<string, DomainQueueRegistration>;

export class PlatformDomainQueueError extends Error {
  constructor(public readonly code: "invalid_registration" | "duplicate_domain" | "unknown_domain" | "unknown_type" | "contract_mismatch", message: string) {
    super(message);
    this.name = "PlatformDomainQueueError";
  }
}

export function defineDomainQueueRegistration(registration: DomainQueueRegistration): DomainQueueRegistration {
  if (!registration.domain.trim() || !isVersion(registration.eventContractVersion) || !isVersion(registration.commandContractVersion)) {
    throw new PlatformDomainQueueError("invalid_registration", "Queue registration requires a domain and stable event/command contracts.");
  }
  return registration;
}

export function createDomainQueueDirectory(...registrations: DomainQueueRegistration[]): DomainQueueDirectory {
  const directory = new Map<string, DomainQueueRegistration>();
  for (const registration of registrations) {
    if (directory.has(registration.domain)) throw new PlatformDomainQueueError("duplicate_domain", `Queue domain ${registration.domain} is registered more than once.`);
    directory.set(registration.domain, registration);
  }
  return directory;
}

export async function dispatchDomainInbox(db: AppDatabase, directory: DomainQueueDirectory, event: InboxEvent<unknown, string>): Promise<unknown> {
  const registration = directory.get(event.domain);
  if (!registration) throw new PlatformDomainQueueError("unknown_domain", `No inbox runtime is registered for ${event.domain}.`);
  if (event.eventContractVersion !== registration.eventContractVersion) throw new PlatformDomainQueueError("contract_mismatch", `Inbox event contract ${event.eventContractVersion} is unsupported for ${event.domain}.`);
  const handler = registration.inbox[event.eventType];
  if (!handler) throw new PlatformDomainQueueError("unknown_type", `Inbox event ${event.eventType} is not registered for ${event.domain}.`);
  return await handler(db, structuredClone(event));
}

export async function dispatchDomainOutbox(db: AppDatabase, directory: DomainQueueDirectory, command: OutboxCommand<unknown, string>): Promise<unknown> {
  const registration = directory.get(command.domain);
  if (!registration) throw new PlatformDomainQueueError("unknown_domain", `No outbox runtime is registered for ${command.domain}.`);
  if (![registration.commandContractVersion, registration.newerCommandContracts?.[command.commandType]].includes(command.commandContractVersion as VersionedContractId)) throw new PlatformDomainQueueError("contract_mismatch", `Outbox command contract ${command.commandContractVersion} is unsupported for ${command.domain}.`);
  const handler = registration.outbox[command.commandType];
  if (!handler) throw new PlatformDomainQueueError("unknown_type", `Outbox command ${command.commandType} is not registered for ${command.domain}.`);
  return await handler(db, structuredClone(command));
}

export async function verifyDomainReconciliationEvidence(
  db: AppDatabase,
  directory: DomainQueueDirectory,
  command: OutboxCommand<unknown, string>,
  providerReference: string,
): Promise<{ verified: true; contractVersion: VersionedContractId; providerReference: string }> {
  const registration = directory.get(command.domain);
  if (!registration || command.commandContractVersion !== registration.commandContractVersion) {
    throw new PlatformDomainQueueError("contract_mismatch", "Reconciliation command does not match a registered domain contract.");
  }
  const verifier = registration.reconciliation?.[command.commandType];
  if (!verifier) throw new PlatformDomainQueueError("unknown_type", `No reconciliation verifier is registered for ${command.commandType}.`);
  if (!providerReference.trim() || !await verifier(db, structuredClone(command), providerReference)) {
    throw new PlatformDomainQueueError("contract_mismatch", "Domain reconciliation evidence was rejected.");
  }
  return { verified: true, contractVersion: registration.commandContractVersion, providerReference };
}

function isVersion(value: string): value is VersionedContractId { return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value); }
