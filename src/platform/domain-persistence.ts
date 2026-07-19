import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../db";
import type { VersionedContractId } from "./domain-tools";

export const DOMAIN_PERSISTENCE_REGISTRATION_SCHEMA_VERSION = "neo-domain-persistence-registration-v1" as const;
export const PLATFORM_EXECUTION_RECORD_SCHEMA_VERSION = "neo-platform-execution-record-v1" as const;

export type DomainPersistenceIdentity<TDomain extends string = string> = {
  tenantId: string;
  domain: TDomain;
  domainAdapterVersion: VersionedContractId;
};

export type DomainPersistenceRegistration<TDomain extends string> = {
  schemaVersion: typeof DOMAIN_PERSISTENCE_REGISTRATION_SCHEMA_VERSION;
  domain: TDomain;
  adapterVersion: VersionedContractId;
  legacyTenantId?: string;
};

export type PlatformExecutionRecord<TDomain extends string = string, TState = object> = DomainPersistenceIdentity<TDomain> & {
  schemaVersion: typeof PLATFORM_EXECUTION_RECORD_SCHEMA_VERSION;
  id: string;
  actorId: string;
  subjectType: string;
  subjectId: string;
  conversationId: string;
  payloadSchemaVersion: VersionedContractId;
  channel: string;
  chatSessionId?: string;
  executionType: string;
  executionKey: string;
  contractVersions: Record<string, VersionedContractId>;
  state: TState;
  createdAt: string;
};

type PlatformExecutionRow = {
  id: string;
  tenant_id: string;
  domain: string;
  domain_adapter_version: string;
  actor_id: string;
  subject_type: string;
  subject_id: string;
  conversation_id: string;
  payload_schema_version: string;
  channel: string;
  chat_session_id: string | null;
  execution_type: string;
  execution_key: string;
  contract_versions_json: string;
  state_json: string;
  created_at: string;
};

export class PlatformDomainPersistenceError extends Error {
  constructor(public readonly code: "invalid_registration" | "domain_mismatch" | "record_not_found", message: string) {
    super(message);
    this.name = "PlatformDomainPersistenceError";
  }
}

export function defineDomainPersistenceRegistration<const TDomain extends string>(
  registration: DomainPersistenceRegistration<TDomain>,
): DomainPersistenceRegistration<TDomain> {
  if (!registration.domain.trim() || !isVersion(registration.adapterVersion) || (registration.legacyTenantId !== undefined && !registration.legacyTenantId.trim())) {
    throw new PlatformDomainPersistenceError("invalid_registration", "Persistence identity requires stable domain, adapter, and tenant identifiers.");
  }
  return registration;
}

export function resolvePersistedDomainIdentity<TDomain extends string>(
  registration: DomainPersistenceRegistration<TDomain>,
  row: { tenant_id?: string | null; domain?: string | null; domain_adapter_version?: string | null },
): DomainPersistenceIdentity<TDomain> {
  const tenantId = row.tenant_id?.trim() || registration.legacyTenantId;
  const domain = row.domain?.trim() || registration.domain;
  const adapterVersion = row.domain_adapter_version?.trim() || registration.adapterVersion;
  if (!tenantId || domain !== registration.domain || !isVersion(adapterVersion)) {
    throw new PlatformDomainPersistenceError("domain_mismatch", "Persisted record does not match the requested tenant/domain contract.");
  }
  return { tenantId, domain: registration.domain, domainAdapterVersion: adapterVersion };
}

export async function appendPlatformExecution<TDomain extends string, TState extends object>(
  db: AppDatabase,
  registration: DomainPersistenceRegistration<TDomain>,
  input: Omit<PlatformExecutionRecord<TDomain, TState>, "schemaVersion" | "id" | "domain" | "domainAdapterVersion" | "subjectType" | "createdAt"> & { id?: string; subjectType?: string; createdAt?: string },
): Promise<PlatformExecutionRecord<TDomain, TState>> {
  if (!input.tenantId.trim() || !input.actorId.trim() || !input.subjectId.trim() || !input.conversationId.trim() || !isVersion(input.payloadSchemaVersion)
    || !input.channel.trim() || !input.executionType.trim() || !input.executionKey.trim()) {
    throw new PlatformDomainPersistenceError("invalid_registration", "Platform execution scope must be explicit.");
  }
  const record: PlatformExecutionRecord<TDomain, TState> = {
    schemaVersion: PLATFORM_EXECUTION_RECORD_SCHEMA_VERSION,
    id: input.id ?? randomUUID(),
    tenantId: input.tenantId,
    domain: registration.domain,
    domainAdapterVersion: registration.adapterVersion,
    actorId: input.actorId,
    subjectType: input.subjectType ?? "domain_subject",
    subjectId: input.subjectId,
    conversationId: input.conversationId,
    payloadSchemaVersion: input.payloadSchemaVersion,
    channel: input.channel,
    ...(input.chatSessionId ? { chatSessionId: input.chatSessionId } : {}),
    executionType: input.executionType,
    executionKey: input.executionKey,
    contractVersions: input.contractVersions,
    state: structuredClone(input.state),
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  await db.execute(
    `INSERT INTO platform_execution_records (
       id, tenant_id, domain, domain_adapter_version, actor_id, subject_type, subject_id, conversation_id, payload_schema_version, channel,
       chat_session_id, execution_type, execution_key, contract_versions_json, state_json, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [record.id, record.tenantId, record.domain, record.domainAdapterVersion, record.actorId, record.subjectType, record.subjectId,
      record.conversationId, record.payloadSchemaVersion, record.channel, record.chatSessionId ?? null, record.executionType, record.executionKey,
      JSON.stringify(record.contractVersions), JSON.stringify(record.state), record.createdAt],
  );
  return record;
}

export async function platformExecutionForScope<TDomain extends string, TState extends object>(
  db: AppDatabase,
  registration: DomainPersistenceRegistration<TDomain>,
  scope: { tenantId: string; executionKey: string },
): Promise<PlatformExecutionRecord<TDomain, TState> | undefined> {
  const row = await db.queryOne<PlatformExecutionRow>(
    `SELECT * FROM platform_execution_records
     WHERE tenant_id = $1 AND domain = $2 AND execution_key = $3`,
    [scope.tenantId, registration.domain, scope.executionKey],
  );
  if (row) return mappedExecution<TDomain, TState>(registration, row, scope.tenantId);
  const crossDomain = await db.queryOne<{ domain: string }>(
    `SELECT domain FROM platform_execution_records
     WHERE tenant_id = $1 AND execution_key = $2 AND domain <> $3 LIMIT 1`,
    [scope.tenantId, scope.executionKey, registration.domain],
  );
  if (crossDomain) throw new PlatformDomainPersistenceError("domain_mismatch", "Persisted execution belongs to another domain.");
  return undefined;
}

function mappedExecution<TDomain extends string, TState extends object>(
  registration: DomainPersistenceRegistration<TDomain>,
  row: PlatformExecutionRow,
  tenantId: string,
): PlatformExecutionRecord<TDomain, TState> {
  const identity = resolvePersistedDomainIdentity(registration, row);
  if (identity.tenantId !== tenantId) throw new PlatformDomainPersistenceError("domain_mismatch", "Persisted execution belongs to another tenant.");
  return {
    schemaVersion: PLATFORM_EXECUTION_RECORD_SCHEMA_VERSION,
    id: row.id,
    ...identity,
    actorId: row.actor_id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    conversationId: row.conversation_id,
    payloadSchemaVersion: row.payload_schema_version as VersionedContractId,
    channel: row.channel,
    ...(row.chat_session_id ? { chatSessionId: row.chat_session_id } : {}),
    executionType: row.execution_type,
    executionKey: row.execution_key,
    contractVersions: JSON.parse(row.contract_versions_json) as Record<string, VersionedContractId>,
    state: JSON.parse(row.state_json) as TState,
    createdAt: row.created_at,
  };
}

function isVersion(value: string): value is VersionedContractId {
  return /^[a-z][a-z0-9-]*-v[1-9][0-9]*$/.test(value);
}
