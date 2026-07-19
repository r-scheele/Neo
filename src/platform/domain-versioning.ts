import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_COMPATIBILITY_REGISTRATION_VERSION = "neo-domain-compatibility-registration-v1" as const;

export type DomainContractMigrator<TPayload> = {
  from: VersionedContractId;
  to: VersionedContractId;
  migrate(payload: TPayload): TPayload;
};

export type DomainCompatibilityRegistration<TDomain extends string, TPayload> = {
  schemaVersion: typeof DOMAIN_COMPATIBILITY_REGISTRATION_VERSION;
  domain: TDomain;
  capability: string;
  currentVersion: VersionedContractId;
  supportedVersions: readonly VersionedContractId[];
  validate(version: VersionedContractId, payload: TPayload): void;
  migrators?: readonly DomainContractMigrator<TPayload>[];
};

export class PlatformDomainCompatibilityError extends Error {
  constructor(
    public readonly code: "invalid_registration" | "unknown_version" | "migration_gap" | "migration_cycle" | "non_deterministic_migration",
    message: string,
  ) {
    super(message);
    this.name = "PlatformDomainCompatibilityError";
  }
}

export function defineDomainCompatibilityRegistration<const TDomain extends string, TPayload>(
  registration: DomainCompatibilityRegistration<TDomain, TPayload>,
): DomainCompatibilityRegistration<TDomain, TPayload> {
  if (!registration.domain.trim() || !registration.capability.trim() || !isVersion(registration.currentVersion)) {
    throw new PlatformDomainCompatibilityError("invalid_registration", "Compatibility registration requires a domain, capability, and current version.");
  }
  const supported = new Set(registration.supportedVersions);
  if (!supported.has(registration.currentVersion) || [...supported].some((version) => !isVersion(version))) {
    throw new PlatformDomainCompatibilityError("invalid_registration", "Supported versions must be unique stable identifiers and include the current version.");
  }
  if (supported.size !== registration.supportedVersions.length) {
    throw new PlatformDomainCompatibilityError("invalid_registration", "Supported contract versions must be unique.");
  }
  const sources = new Set<string>();
  for (const migrator of registration.migrators ?? []) {
    if (!supported.has(migrator.from) || !supported.has(migrator.to) || migrator.from === migrator.to || sources.has(migrator.from)) {
      throw new PlatformDomainCompatibilityError("invalid_registration", "Migrators must form an unambiguous path between supported versions.");
    }
    sources.add(migrator.from);
  }
  return registration;
}

export function negotiateDomainContract<TDomain extends string, TPayload>(
  registration: DomainCompatibilityRegistration<TDomain, TPayload>,
  input: { domain: string; version: VersionedContractId; payload: TPayload; migrateToCurrent?: boolean },
): { domain: TDomain; sourceVersion: VersionedContractId; version: VersionedContractId; payload: TPayload; migrated: boolean; path: VersionedContractId[] } {
  if (input.domain !== registration.domain || !registration.supportedVersions.includes(input.version)) {
    throw new PlatformDomainCompatibilityError("unknown_version", `${input.domain}:${input.version} is not supported for ${registration.capability}.`);
  }
  registration.validate(input.version, structuredClone(input.payload));
  if (input.version === registration.currentVersion || input.migrateToCurrent === false) {
    return { domain: registration.domain, sourceVersion: input.version, version: input.version, payload: structuredClone(input.payload), migrated: false, path: [input.version] };
  }

  let version = input.version;
  let payload = structuredClone(input.payload);
  const path: VersionedContractId[] = [version];
  const seen = new Set<string>();
  while (version !== registration.currentVersion) {
    if (seen.has(version)) throw new PlatformDomainCompatibilityError("migration_cycle", `Migration cycle detected at ${version}.`);
    seen.add(version);
    const migrator = registration.migrators?.find((candidate) => candidate.from === version);
    if (!migrator) throw new PlatformDomainCompatibilityError("migration_gap", `No migration path from ${version} to ${registration.currentVersion}.`);
    const source = structuredClone(payload);
    const first = migrator.migrate(structuredClone(source));
    const second = migrator.migrate(structuredClone(source));
    if (canonicalJson(first) !== canonicalJson(second)) {
      throw new PlatformDomainCompatibilityError("non_deterministic_migration", `Migrator ${migrator.from} -> ${migrator.to} is not deterministic.`);
    }
    payload = first;
    version = migrator.to;
    registration.validate(version, structuredClone(payload));
    path.push(version);
  }
  return { domain: registration.domain, sourceVersion: input.version, version, payload, migrated: true, path };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, canonicalValue(item)]));
}

function isVersion(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value);
}
