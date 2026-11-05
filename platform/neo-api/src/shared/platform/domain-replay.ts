import type { VersionedContractId } from "./domain-tools";
import { negotiateDomainContract, type DomainCompatibilityRegistration } from "./domain-versioning";

export const DOMAIN_REPLAY_REGISTRATION_SCHEMA_VERSION = "neo-domain-replay-registration-v1" as const;
export const PLATFORM_REPLAY_ARTIFACT_VERSION = "neo-platform-replay-artifact-v1" as const;

export type PlatformReplayBinding = {
  tenantId: string;
  domain: string;
  adapterVersion: VersionedContractId;
  actorId: string;
  subjectId: string;
  sessionId: string;
};

export type PlatformReplayArtifact<TSchemaVersion extends string, TPayload> = PlatformReplayBinding & {
  version: typeof PLATFORM_REPLAY_ARTIFACT_VERSION;
  schemaVersion: TSchemaVersion;
  payload: TPayload;
};

export type DomainReplayCodec<TPayload, TOutput> = {
  validate(payload: TPayload): void;
  replay(payload: TPayload): TOutput;
};

export type DomainReplayRegistration<TDomain extends string, TSchemaVersion extends string, TPayload, TOutput> = {
  schemaVersion: typeof DOMAIN_REPLAY_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  adapterVersion: VersionedContractId;
  codecs: Record<TSchemaVersion, DomainReplayCodec<TPayload, TOutput>>;
  compatibility?: DomainCompatibilityRegistration<TDomain, TPayload>;
};

export type DomainReplayDispatcher = {
  domain: string;
  adapterVersion: VersionedContractId;
  replay(artifact: PlatformReplayArtifact<string, unknown>, expected?: PlatformReplayBinding): unknown;
};

export type DomainReplayDirectory = ReadonlyMap<string, DomainReplayDispatcher>;

export class PlatformDomainReplayError extends Error {
  constructor(public readonly code: "invalid_registration" | "unknown_domain" | "unknown_version" | "binding_mismatch", message: string) {
    super(message);
    this.name = "PlatformDomainReplayError";
  }
}

export function defineDomainReplayRegistration<
  const TDomain extends string,
  const TSchemaVersion extends string,
  TPayload,
  TOutput,
>(registration: DomainReplayRegistration<TDomain, TSchemaVersion, TPayload, TOutput>): DomainReplayRegistration<TDomain, TSchemaVersion, TPayload, TOutput> {
  if (!registration.domain.trim() || !isVersion(registration.adapterVersion) || Object.keys(registration.codecs).length === 0) {
    throw new PlatformDomainReplayError("invalid_registration", "Replay registration requires stable domain, adapter, and codec versions.");
  }
  return registration;
}

export function createDomainReplayDispatcher<TDomain extends string, TSchemaVersion extends string, TPayload, TOutput>(
  registration: DomainReplayRegistration<TDomain, TSchemaVersion, TPayload, TOutput>,
): DomainReplayDispatcher {
  return {
    domain: registration.domain,
    adapterVersion: registration.adapterVersion,
    replay: (artifact, expected) => replayDomainArtifact(registration, artifact as PlatformReplayArtifact<TSchemaVersion, TPayload>, expected),
  };
}

export function createDomainReplayDirectory(...dispatchers: DomainReplayDispatcher[]): DomainReplayDirectory {
  const directory = new Map<string, DomainReplayDispatcher>();
  for (const dispatcher of dispatchers) {
    if (directory.has(dispatcher.domain)) throw new PlatformDomainReplayError("invalid_registration", `Replay domain ${dispatcher.domain} is registered more than once.`);
    directory.set(dispatcher.domain, dispatcher);
  }
  return directory;
}

export function dispatchDomainReplay(directory: DomainReplayDirectory, artifact: PlatformReplayArtifact<string, unknown>, expected?: PlatformReplayBinding): unknown {
  const dispatcher = directory.get(artifact.domain);
  if (!dispatcher) throw new PlatformDomainReplayError("unknown_domain", `No replay dispatcher is registered for ${artifact.domain}.`);
  return dispatcher.replay(structuredClone(artifact), expected);
}

export function replayDomainArtifact<
  TDomain extends string,
  TSchemaVersion extends string,
  TPayload,
  TOutput,
>(
  registration: DomainReplayRegistration<TDomain, TSchemaVersion, TPayload, TOutput>,
  artifact: PlatformReplayArtifact<TSchemaVersion, TPayload>,
  expected?: PlatformReplayBinding,
): TOutput {
  if (artifact.domain !== registration.domain) {
    throw new PlatformDomainReplayError("unknown_domain", `Replay registration ${registration.domain} cannot replay ${artifact.domain}.`);
  }
  if (artifact.adapterVersion !== registration.adapterVersion) {
    throw new PlatformDomainReplayError("binding_mismatch", "Replay adapter version does not match the registered domain adapter.");
  }
  assertBinding(artifact, expected);
  let version = artifact.schemaVersion;
  let payload = artifact.payload;
  let codec = registration.codecs[version];
  if (!codec && registration.compatibility) {
    const negotiated = negotiateDomainContract(registration.compatibility, {
      domain: artifact.domain,
      version: version as VersionedContractId,
      payload,
    });
    version = negotiated.version as TSchemaVersion;
    payload = negotiated.payload;
    codec = registration.codecs[version];
  }
  if (!codec) throw new PlatformDomainReplayError("unknown_version", `Replay schema ${artifact.schemaVersion} is not registered for ${artifact.domain}.`);
  codec.validate(payload);
  return codec.replay(structuredClone(payload));
}

function assertBinding(binding: PlatformReplayBinding, expected?: PlatformReplayBinding): void {
  if (![binding.tenantId, binding.domain, binding.actorId, binding.subjectId, binding.sessionId].every((value) => value.trim())) {
    throw new PlatformDomainReplayError("binding_mismatch", "Replay tenant, domain, actor, subject, and session bindings are required.");
  }
  if (expected && (binding.tenantId !== expected.tenantId || binding.domain !== expected.domain
    || binding.adapterVersion !== expected.adapterVersion || binding.actorId !== expected.actorId
    || binding.subjectId !== expected.subjectId || binding.sessionId !== expected.sessionId)) {
    throw new PlatformDomainReplayError("binding_mismatch", "Replay artifact does not match the exact frozen binding.");
  }
}

function isVersion(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value);
}
