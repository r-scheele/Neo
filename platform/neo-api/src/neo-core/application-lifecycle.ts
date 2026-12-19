import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import { claimDomainConfirmation, completeDomainConfirmation } from "../shared/platform/domain-confirmation";
import {
  compileNeoApplicationDefinition,
  compileNeoApplicationDraft,
  NEO_APPLICATION_DEFINITION_CONTRACT_VERSION,
  NeoApplicationDefinitionError,
  type NeoApplicationDefinition,
} from "./application-definition";
import {
  NeoTenantIsolationError,
  resolveNeoCoreTenantContext,
  type NeoTenantIsolationErrorCode,
} from "./tenant-isolation";
import { formPublicationRegistration, formPublicationSession } from "./form-publication-confirmation";
import { assertSupportedScheduledActions } from "./scheduled-action-rules";
import { insertNeoCoreAuditLog } from "./workspace-audit";
import { validateApprovalAssignments } from "./workflow-store";

export const NEO_APPLICATION_LIFECYCLE_ACTIONS = {
  definitionCreated: "neo.application_definition.created",
  draftUpdated: "neo.application_definition.draft_updated",
  versionPublished: "neo.application_version.published",
  definitionRetired: "neo.application_definition.retired",
} as const;

export type NeoApplicationDefinitionStatus = "active" | "retired";
export type NeoApplicationDefinitionRecord = {
  id: string;
  workspaceId: string;
  key: string;
  name: string;
  status: NeoApplicationDefinitionStatus;
  draftDigestSha256: string;
  latestVersionId?: string;
  createdByUserId: string;
  updatedByUserId: string;
  createdAt: string;
  updatedAt: string;
  retiredAt?: string;
};
export type NeoApplicationDefinitionVersionRecord = {
  id: string;
  workspaceId: string;
  definitionId: string;
  versionNumber: number;
  contractVersion: number;
  digestSha256: string;
  definition: NeoApplicationDefinition;
  canonicalJson: string;
  publishedByUserId: string;
  publishedAt: string;
};
export type NeoApplicationDefinitionRenameMapping = { recordKey: string; fromFieldKey: string; toFieldKey: string };
export type NeoApplicationCompatibilityChange = {
  path: string;
  kind: "additive" | "compatible" | "rename" | "incompatible";
  description: string;
};
export type NeoApplicationCompatibilityReport = {
  compatible: boolean;
  changes: NeoApplicationCompatibilityChange[];
  incompatiblePaths: string[];
};
export type NeoApplicationVersionPreview = {
  definitionId: string;
  key: string;
  name: string;
  digestSha256: string;
  canonicalJson: string;
  latestVersionId?: string;
  latestDigestSha256?: string;
  compatibility: NeoApplicationCompatibilityReport;
};
export type NeoApplicationVersionPublishResult = {
  version: NeoApplicationDefinitionVersionRecord;
  created: boolean;
  compatibility: NeoApplicationCompatibilityReport;
};
export type NeoApplicationReplayResult = {
  version: NeoApplicationDefinitionVersionRecord;
  compiled: ReturnType<typeof compileNeoApplicationDefinition>;
};

export type NeoApplicationLifecycleErrorCode = NeoTenantIsolationErrorCode | "conflict" | "stale_preview" | "incompatible_change" | "confirmation_required" | "invalid_mapping" | "retired" | "integrity_error";
export class NeoApplicationLifecycleError extends Error {
  constructor(public readonly code: NeoApplicationLifecycleErrorCode, message: string) {
    super(message);
    this.name = "NeoApplicationLifecycleError";
  }
}

type DefinitionRow = {
  id: string; workspace_id: string; key: string; name: string; status: NeoApplicationDefinitionStatus;
  draft_definition_json: string; draft_digest_sha256: string; latest_version_id: string | null;
  form_publish_requires_confirmation: boolean;
  created_by_user_id: string; updated_by_user_id: string; created_at: string; updated_at: string; retired_at: string | null;
};
type VersionRow = {
  id: string; workspace_id: string; definition_id: string; version_number: number; contract_version: number;
  digest_sha256: string; definition_json: string; published_by_user_id: string; published_at: string;
};

export async function createNeoApplicationDraft(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; key: string; name: string; definition: unknown; now?: string;
}): Promise<NeoApplicationDefinitionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "key", "name", "definition", "now"]), "Application draft creation");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const key = requiredKey(input.key, "Application key");
  const name = requiredText(input.name, "Application name", 160);
  const compiled = compileOrThrow(input.definition, compileNeoApplicationDraft);
  const now = validateNow(input.now);
  const id = randomUUID();
  try {
    return await db.transaction(async (transaction) => {
      const existing = await transaction.queryOne<{ id: string }>("SELECT id FROM neo_application_definitions WHERE workspace_id = $1 AND key = $2", [context.workspaceId, key]);
      if (existing) throw new NeoApplicationLifecycleError("conflict", "An application definition with this key already exists in the workspace.");
      await transaction.execute(
        `INSERT INTO neo_application_definitions (
          id, workspace_id, key, name, status, draft_definition_json, draft_digest_sha256, latest_version_id,
          created_by_user_id, updated_by_user_id, created_at, updated_at, retired_at
        ) VALUES ($1, $2, $3, $4, 'active', $5, $6, NULL, $7, $7, $8, $8, NULL)`,
        [id, context.workspaceId, key, name, compiled.canonicalJson, compiled.digestSha256, context.actorUserId, now],
      );
      const record = mapDefinitionRow(await loadDefinitionRow(transaction, context.workspaceId, id));
      await insertNeoCoreAuditLog(transaction, context.workspaceId, {
        actor: { actorType: "user", actorId: context.actorUserId },
        action: NEO_APPLICATION_LIFECYCLE_ACTIONS.definitionCreated,
        entityType: "neo_application_definition",
        entityId: id,
        before: null,
        after: definitionAuditSnapshot(record),
      });
      return record;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new NeoApplicationLifecycleError("conflict", "An application definition with this key already exists in the workspace.");
    throw error;
  }
}

export async function updateNeoApplicationDraft(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; definitionId: string; name?: string; definition: unknown; now?: string;
}): Promise<NeoApplicationDefinitionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "definitionId", "name", "definition", "now"]), "Application draft update");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const definitionId = requiredText(input.definitionId, "Application definition id", 200);
  const compiled = compileOrThrow(input.definition, compileNeoApplicationDraft);
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<DefinitionRow>(
      "SELECT * FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [context.workspaceId, definitionId],
    );
    if (!row) throw new NeoApplicationLifecycleError("not_found", "Application definition not found.");
    if (row.status === "retired") throw new NeoApplicationLifecycleError("retired", "Retired application definitions cannot be edited.");
    const before = mapDefinitionRow(row);
    const name = input.name === undefined ? before.name : requiredText(input.name, "Application name", 160);
    await transaction.execute(
      "UPDATE neo_application_definitions SET name = $1, draft_definition_json = $2, draft_digest_sha256 = $3, updated_by_user_id = $4, updated_at = $5 WHERE workspace_id = $6 AND id = $7",
      [name, compiled.canonicalJson, compiled.digestSha256, context.actorUserId, now, context.workspaceId, definitionId],
    );
    const record = mapDefinitionRow(await loadDefinitionRow(transaction, context.workspaceId, definitionId));
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId },
      action: NEO_APPLICATION_LIFECYCLE_ACTIONS.draftUpdated,
      entityType: "neo_application_definition",
      entityId: definitionId,
      before: definitionAuditSnapshot(before),
      after: definitionAuditSnapshot(record),
    });
    return record;
  });
}

export async function getNeoApplicationDefinition(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; definitionId: string;
}): Promise<NeoApplicationDefinitionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "definitionId"]), "Application definition read");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "workspace.read");
  const definitionId = requiredText(input.definitionId, "Application definition id", 200);
  const row = await db.queryOne<DefinitionRow>("SELECT * FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2", [context.workspaceId, definitionId]);
  if (!row) throw new NeoApplicationLifecycleError("not_found", "Application definition not found.");
  return mapDefinitionRow(row);
}

export async function listNeoApplicationDefinitions(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string;
}): Promise<NeoApplicationDefinitionRecord[]> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId"]), "Application definition list");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "workspace.read");
  const rows = await db.query<DefinitionRow>(
    "SELECT * FROM neo_application_definitions WHERE workspace_id = $1 ORDER BY key ASC",
    [context.workspaceId],
  );
  return rows.map(mapDefinitionRow);
}

export async function previewNeoApplicationDefinition(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; definitionId: string; renameMappings?: NeoApplicationDefinitionRenameMapping[];
}): Promise<NeoApplicationVersionPreview> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "definitionId", "renameMappings"]), "Application preview");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const definitionId = requiredText(input.definitionId, "Application definition id", 200);
  const row = await db.queryOne<DefinitionRow>("SELECT * FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2", [context.workspaceId, definitionId]);
  if (!row) throw new NeoApplicationLifecycleError("not_found", "Application definition not found.");
  const compiled = compileStoredDefinition(row.draft_definition_json, row.draft_digest_sha256);
  const latest = await loadLatestVersion(db, context.workspaceId, definitionId);
  const compatibility = latest
    ? analyzeNeoApplicationDefinitionCompatibility(parseStoredDefinition(latest.definition_json), compiled.definition, { renameMappings: input.renameMappings })
    : { compatible: true, changes: [], incompatiblePaths: [] };
  return {
    definitionId,
    key: row.key,
    name: row.name,
    digestSha256: compiled.digestSha256,
    canonicalJson: compiled.canonicalJson,
    ...(latest ? { latestVersionId: latest.id, latestDigestSha256: latest.digest_sha256 } : {}),
    compatibility,
  };
}

export async function publishNeoApplicationDefinition(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; definitionId: string;
  acknowledgeIncompatiblePaths?: string[]; renameMappings?: NeoApplicationDefinitionRenameMapping[]; now?: string;
} & ({ expectedDigest: string; formConfirmation?: undefined } | {
  expectedDigest?: undefined; formConfirmation: { token: string; sessionId: string };
})): Promise<NeoApplicationVersionPublishResult> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "definitionId", "expectedDigest", "formConfirmation", "acknowledgeIncompatiblePaths", "renameMappings", "now"]), "Application publish");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const definitionId = requiredText(input.definitionId, "Application definition id", 200);
  const expectedDigest = input.formConfirmation ? undefined : digestValue(input.expectedDigest, "Expected preview digest");
  const now = validateNow(input.now);
  const acknowledged = input.acknowledgeIncompatiblePaths === undefined ? [] : validatePathList(input.acknowledgeIncompatiblePaths);
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<DefinitionRow>(
      "SELECT * FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [context.workspaceId, definitionId],
    );
    if (!row) throw new NeoApplicationLifecycleError("not_found", "Application definition not found.");
    if (row.status === "retired") throw new NeoApplicationLifecycleError("retired", "Retired application definitions cannot publish new versions.");
    if (row.form_publish_requires_confirmation && !input.formConfirmation) {
      throw new NeoApplicationLifecycleError("confirmation_required", "Review and confirm these form changes before publishing.");
    }
    const confirmation = input.formConfirmation
      ? await claimDomainConfirmation(transaction, formPublicationRegistration, {
        tenantId: context.workspaceId, token: input.formConfirmation.token,
        actorId: context.actorUserId, subjectId: row.id,
        sessionId: formPublicationSession(context.actorUserId, input.formConfirmation.sessionId, row.id),
        confirmationEventId: randomUUID(),
      }) : undefined;
    const compiled = compileStoredDefinition(row.draft_definition_json, row.draft_digest_sha256);
    if (compiled.digestSha256 !== (confirmation?.payload.digest ?? expectedDigest)
      || (confirmation && row.latest_version_id !== confirmation.payload.latestVersionId)) {
      throw new NeoApplicationLifecycleError("stale_preview", "The form or published version changed; review the latest draft before publishing.");
    }
    const latest = await loadLatestVersion(transaction, context.workspaceId, definitionId);
    if (latest && latest.digest_sha256 === compiled.digestSha256) {
      const compatibility = analyzeNeoApplicationDefinitionCompatibility(parseStoredDefinition(latest.definition_json), compiled.definition, { renameMappings: input.renameMappings });
      if (confirmation) {
        await transaction.execute(
          "UPDATE neo_application_definitions SET form_publish_requires_confirmation = FALSE WHERE workspace_id = $1 AND id = $2",
          [context.workspaceId, definitionId],
        );
        await completeDomainConfirmation(transaction, formPublicationRegistration, {
          tenantId: context.workspaceId, id: confirmation.id, result: { versionId: latest.id, created: false },
        });
      }
      return { version: mapVersionRow(latest), created: false, compatibility };
    }
    compileOrThrow(compiled.definition, compileNeoApplicationDraft);
    const existingDigest = await transaction.queryOne<VersionRow>(
      "SELECT * FROM neo_application_definition_versions WHERE workspace_id = $1 AND definition_id = $2 AND digest_sha256 = $3",
      [context.workspaceId, definitionId, compiled.digestSha256],
    );
    if (existingDigest) {
      throw new NeoApplicationLifecycleError("conflict", "An immutable version with this digest was already published; publish a new change or perform an explicit rollback instead of reusing an older digest.");
    }
    const compatibility = latest
      ? analyzeNeoApplicationDefinitionCompatibility(parseStoredDefinition(latest.definition_json), compiled.definition, { renameMappings: input.renameMappings })
      : { compatible: true, changes: [], incompatiblePaths: [] };
    if (!compatibility.compatible) {
      const expectedAck = compatibility.incompatiblePaths;
      const same = acknowledged.length === expectedAck.length && acknowledged.every((value, index) => value === expectedAck[index]);
      if (confirmation || !same) {
        throw new NeoApplicationLifecycleError("incompatible_change", `Incompatible changes require explicit acknowledgement: ${expectedAck.join(", ")}.`);
      }
    }
    assertSupportedScheduledActions(compiled.definition);
    if (compiled.definition.workflow.approvals) {
      await validateApprovalAssignments(transaction, {
        workspaceId: context.workspaceId, definitionId, policies: compiled.definition.workflow.approvals,
      });
    }
    const versionNumber = (latest?.version_number ?? 0) + 1;
    const versionId = randomUUID();
    await transaction.execute(
      `INSERT INTO neo_application_definition_versions (
        id, workspace_id, definition_id, version_number, contract_version, digest_sha256, definition_json, published_by_user_id, published_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [versionId, context.workspaceId, definitionId, versionNumber, compiled.definition.contractVersion ?? NEO_APPLICATION_DEFINITION_CONTRACT_VERSION, compiled.digestSha256, compiled.canonicalJson, context.actorUserId, now],
    );
    await transaction.execute(
      "UPDATE neo_application_definitions SET latest_version_id = $1, updated_by_user_id = $2, updated_at = $3, form_publish_requires_confirmation = FALSE WHERE workspace_id = $4 AND id = $5",
      [versionId, context.actorUserId, now, context.workspaceId, definitionId],
    );
    const version = mapVersionRow(await loadVersionRow(transaction, context.workspaceId, versionId));
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId },
      action: NEO_APPLICATION_LIFECYCLE_ACTIONS.versionPublished,
      entityType: "neo_application_version",
      entityId: versionId,
      before: null,
      after: { definitionId, key: row.key, versionNumber, contractVersion: version.contractVersion, digestSha256: version.digestSha256 },
    });
    if (confirmation) {
      await completeDomainConfirmation(transaction, formPublicationRegistration, {
        tenantId: context.workspaceId, id: confirmation.id, result: { versionId, created: true },
      });
    }
    return { version, created: true, compatibility };
  });
}

export async function retireNeoApplicationDefinition(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; definitionId: string; now?: string;
}): Promise<NeoApplicationDefinitionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "definitionId", "now"]), "Application retirement");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const definitionId = requiredText(input.definitionId, "Application definition id", 200);
  const now = validateNow(input.now);
  return await db.transaction(async (transaction) => {
    const row = await transaction.queryOne<DefinitionRow>(
      "SELECT * FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [context.workspaceId, definitionId],
    );
    if (!row) throw new NeoApplicationLifecycleError("not_found", "Application definition not found.");
    const before = mapDefinitionRow(row);
    if (before.status === "retired") return before;
    await transaction.execute(
      "UPDATE neo_application_definitions SET status = 'retired', retired_at = $1, updated_by_user_id = $2, updated_at = $1 WHERE workspace_id = $3 AND id = $4",
      [now, context.actorUserId, context.workspaceId, definitionId],
    );
    const record = mapDefinitionRow(await loadDefinitionRow(transaction, context.workspaceId, definitionId));
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId },
      action: NEO_APPLICATION_LIFECYCLE_ACTIONS.definitionRetired,
      entityType: "neo_application_definition",
      entityId: definitionId,
      before: definitionAuditSnapshot(before),
      after: definitionAuditSnapshot(record),
    });
    return record;
  });
}

export async function listNeoApplicationDefinitionVersions(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; definitionId: string;
}): Promise<NeoApplicationDefinitionVersionRecord[]> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "definitionId"]), "Application version list");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "workspace.read");
  const definitionId = requiredText(input.definitionId, "Application definition id", 200);
  const definition = await db.queryOne<{ id: string }>("SELECT id FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2", [context.workspaceId, definitionId]);
  if (!definition) throw new NeoApplicationLifecycleError("not_found", "Application definition not found.");
  const rows = await db.query<VersionRow>(
    "SELECT * FROM neo_application_definition_versions WHERE workspace_id = $1 AND definition_id = $2 ORDER BY version_number DESC",
    [context.workspaceId, definitionId],
  );
  return rows.map(mapVersionRow);
}

export async function getNeoApplicationDefinitionVersion(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; versionId: string;
}): Promise<NeoApplicationDefinitionVersionRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "versionId"]), "Application version read");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "workspace.read");
  const versionId = requiredText(input.versionId, "Application version id", 200);
  const row = await db.queryOne<VersionRow>("SELECT * FROM neo_application_definition_versions WHERE workspace_id = $1 AND id = $2", [context.workspaceId, versionId]);
  if (!row) throw new NeoApplicationLifecycleError("not_found", "Application version not found.");
  return mapVersionRow(row);
}

export async function replayNeoApplicationDefinitionVersion(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; versionId: string;
}): Promise<NeoApplicationReplayResult> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "versionId"]), "Application version replay");
  const context = await requireTenantContext(db, input.actorUserId, input.workspaceId, "workspace.read");
  const versionId = requiredText(input.versionId, "Application version id", 200);
  const row = await loadVersionRow(db, context.workspaceId, versionId);
  return compileStoredVersionRow(row);
}

// Workspace-scoped, integrity-verified version load with NO authorisation check. Callers that have
// already resolved their own operation context (programme-runtime) use this so a role holding only
// the operation's specific permission is not additionally required to hold workspace.read.
export async function loadNeoApplicationDefinitionVersion(db: AppDatabase, input: {
  workspaceId: string; versionId: string;
}): Promise<NeoApplicationReplayResult> {
  assertKnownKeys(input, new Set(["workspaceId", "versionId"]), "Application version load");
  const versionId = requiredText(input.versionId, "Application version id", 200);
  const row = await loadVersionRow(db, input.workspaceId, versionId);
  return compileStoredVersionRow(row);
}

export function analyzeNeoApplicationDefinitionCompatibility(
  previous: NeoApplicationDefinition,
  candidate: NeoApplicationDefinition,
  input: { renameMappings?: NeoApplicationDefinitionRenameMapping[] } = {},
): NeoApplicationCompatibilityReport {
  assertKnownKeys(input, new Set(["renameMappings"]), "Compatibility analysis");
  const mappings = validateRenameMappings(previous, candidate, input.renameMappings ?? []);
  const changes: NeoApplicationCompatibilityChange[] = [];
  const add = (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string): void => {
    changes.push({ path, kind, description });
  };
  if (previous.identity.name !== candidate.identity.name) add("identity.name", "compatible", "Application name changed.");
  if (previous.identity.type !== candidate.identity.type) add("identity.type", "incompatible", "Application type changed.");
  if (previous.identity.slug !== candidate.identity.slug) add("identity.slug", "compatible", "Application slug changed.");
  if (previous.identity.description !== candidate.identity.description) add("identity.description", "compatible", "Application description changed.");

  const previousRecords = new Map(previous.records.map((record) => [record.key, record]));
  const candidateRecords = new Map(candidate.records.map((record) => [record.key, record]));
  for (const key of [...previousRecords.keys()].sort()) if (!candidateRecords.has(key)) add(`records.${key}`, "incompatible", "Record was removed.");
  for (const key of [...candidateRecords.keys()].sort()) if (!previousRecords.has(key)) add(`records.${key}`, "additive", "Record was added.");
  for (const recordKey of [...previousRecords.keys()].sort()) {
    const oldRecord = previousRecords.get(recordKey)!;
    const newRecord = candidateRecords.get(recordKey);
    if (!newRecord) continue;
    const oldFields = new Map(oldRecord.fields.map((field) => [field.key, field]));
    const newFields = new Map(newRecord.fields.map((field) => [field.key, field]));
    const recordMappings = mappings.filter((mapping) => mapping.recordKey === recordKey);
    if (oldRecord.nameFieldKey !== newRecord.nameFieldKey) {
      const renamed = newRecord.nameFieldKey && !oldFields.has(newRecord.nameFieldKey)
        && recordMappings.some((mapping) => mapping.fromFieldKey === oldRecord.nameFieldKey && mapping.toFieldKey === newRecord.nameFieldKey);
      add(`records.${recordKey}.nameFieldKey`, renamed ? "rename" : "incompatible",
        `Printed name field changed from ${oldRecord.nameFieldKey ?? "default"} to ${newRecord.nameFieldKey ?? "default"}.`);
    }
    const renamedFrom = new Set(recordMappings.map((mapping) => mapping.fromFieldKey));
    const renamedTo = new Set(recordMappings.map((mapping) => mapping.toFieldKey));
    for (const fieldKey of [...oldFields.keys()].sort(compareKeys)) {
      const oldField = oldFields.get(fieldKey)!;
      const newField = newFields.get(fieldKey);
      if (!newField) {
        const mapping = recordMappings.find((candidate) => candidate.fromFieldKey === fieldKey);
        if (mapping) {
          const mappedField = newFields.get(mapping.toFieldKey);
          if (mappedField) compareFields(recordKey, oldField, mappedField, add);
          continue;
        }
        if (renamedFrom.has(fieldKey)) continue;
        add(`records.${recordKey}.fields.${fieldKey}`, "incompatible", "Field was removed.");
        continue;
      }
      compareFields(recordKey, oldField, newField, add);
    }
    for (const mapping of recordMappings) add(`records.${recordKey}.fields.${mapping.fromFieldKey}`, "rename", `Field renamed to ${mapping.toFieldKey}.`);
    for (const fieldKey of [...newFields.keys()].sort()) {
      if (oldFields.has(fieldKey) || renamedTo.has(fieldKey)) continue;
      const newField = newFields.get(fieldKey)!;
      if (newField.required) add(`records.${recordKey}.fields.${fieldKey}`, "incompatible", "A required field was added; existing records would be missing it.");
      else add(`records.${recordKey}.fields.${fieldKey}`, "additive", "Optional field was added.");
    }
  }

  compareForms(previous, candidate, mappings, add);
  compareRoles(previous, candidate, add);
  compareWorkflow(previous, candidate, add);
  compareCapacity(previous, candidate, add);
  comparePayments(previous, candidate, add);
  compareSimpleKeyedCollection("capabilities", previous.capabilities, candidate.capabilities, add);
  comparePages(previous, candidate, add);
  compareSimpleKeyedCollection("scheduledActions", previous.scheduledActions, candidate.scheduledActions, add);

  changes.sort((left, right) => compareKeys(left.path, right.path) || compareKeys(left.kind, right.kind));
  const incompatiblePaths = [...new Set(changes.filter((change) => change.kind === "incompatible").map((change) => change.path))].sort();
  return { compatible: incompatiblePaths.length === 0, changes, incompatiblePaths };
}

function compareFields(recordKey: string, oldField: NeoApplicationDefinition["records"][number]["fields"][number], newField: NeoApplicationDefinition["records"][number]["fields"][number], add: (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string) => void): void {
  const base = `records.${recordKey}.fields.${oldField.key}`;
  if (oldField.type !== newField.type) {
    add(`${base}.type`, "incompatible", "Field type changed.");
    return;
  }
  if (!oldField.required && newField.required) add(`${base}.required`, "incompatible", "Field became required; existing records may lack it.");
  else if (oldField.required && !newField.required) add(`${base}.required`, "compatible", "Field became optional.");
  if ((oldField.type === "select" || oldField.type === "multi_select")) {
    const oldValues = new Set((oldField.options ?? []).map((option) => option.value));
    const newValues = new Set((newField.options ?? []).map((option) => option.value));
    for (const value of oldValues) if (!newValues.has(value)) add(`${base}.options.${value}`, "incompatible", "Select option was removed.");
    for (const value of newValues) if (!oldValues.has(value)) add(`${base}.options.${value}`, "additive", "Select option was added.");
  }
  const ignored = new Set(["required", "options", "label", "description", "key"]);
  const propertyKeys = new Set([...Object.keys(oldField), ...Object.keys(newField)]);
  for (const key of [...propertyKeys].sort(compareKeys)) {
    if (ignored.has(key)) continue;
    const before = (oldField as Record<string, unknown>)[key];
    const after = (newField as Record<string, unknown>)[key];
    if (before === undefined && after !== undefined) add(`${base}.${key}`, "incompatible", `Field constraint ${key} was added.`);
    else if (before !== undefined && after === undefined) add(`${base}.${key}`, "incompatible", `Field constraint ${key} was removed.`);
    else if (stableJson(before) !== stableJson(after)) add(`${base}.${key}`, "incompatible", `Field property ${key} changed.`);
  }
}

function compareForms(previous: NeoApplicationDefinition, candidate: NeoApplicationDefinition, mappings: NeoApplicationDefinitionRenameMapping[], add: (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string) => void): void {
  const oldForms = new Map(previous.forms.map((form) => [form.key, form]));
  const newForms = new Map(candidate.forms.map((form) => [form.key, form]));
  for (const key of [...oldForms.keys()].sort()) if (!newForms.has(key)) add(`forms.${key}`, "incompatible", "Form was removed.");
  for (const key of [...newForms.keys()].sort()) if (!oldForms.has(key)) add(`forms.${key}`, "additive", "Form was added.");
  for (const key of [...oldForms.keys()].sort()) {
    const oldForm = oldForms.get(key)!;
    const newForm = newForms.get(key);
    if (!newForm) continue;
    if (oldForm.recordKey !== newForm.recordKey) add(`forms.${key}.recordKey`, "incompatible", "Form bound to a different record.");
    if (oldForm.title !== newForm.title) add(`forms.${key}.title`, "compatible", "Form title changed.");
    if (stableJson(oldForm.duplicateFields ?? []) !== stableJson(newForm.duplicateFields ?? [])) {
      add(`forms.${key}.duplicateFields`, "incompatible", "Form duplicate policy changed.");
    }
    if (oldForm.duplicateParticipantField !== newForm.duplicateParticipantField) {
      add(`forms.${key}.duplicateParticipantField`, "incompatible", "Form participant duplicate policy changed.");
    }
    if (oldForm.accentColor !== newForm.accentColor) add(`forms.${key}.accentColor`, "compatible", "Form accent color changed.");
    if (oldForm.description !== newForm.description) add(`forms.${key}.description`, "compatible", "Form description changed.");
    const oldSections = new Map(oldForm.sections.map((section) => [section.key, section]));
    const newSections = new Map(newForm.sections.map((section) => [section.key, section]));
    for (const sectionKey of [...oldSections.keys()].sort()) if (!newSections.has(sectionKey)) add(`forms.${key}.sections.${sectionKey}`, "incompatible", "Form section was removed.");
    for (const sectionKey of [...newSections.keys()].sort()) if (!oldSections.has(sectionKey)) add(`forms.${key}.sections.${sectionKey}`, "additive", "Form section was added.");
    for (const sectionKey of [...oldSections.keys()].sort()) {
      const oldSection = oldSections.get(sectionKey)!;
      const newSection = newSections.get(sectionKey);
      if (!newSection) continue;
      if (stableJson(oldSection.repeatable ?? null) !== stableJson(newSection.repeatable ?? null)) add(`forms.${key}.sections.${sectionKey}.repeatable`, "incompatible", "Repeatable section bounds changed.");
      if ((oldSection.step ?? 1) !== (newSection.step ?? 1)) add(`forms.${key}.sections.${sectionKey}.step`, "compatible", "Form section step changed.");
      if ((oldSection.title ?? "") !== (newSection.title ?? "")) add(`forms.${key}.sections.${sectionKey}.title`, "compatible", "Section title changed.");
      const renamesForRecord = new Map(mappings.filter((mapping) => mapping.recordKey === oldForm.recordKey).map((mapping) => [mapping.toFieldKey, mapping.fromFieldKey]));
      const oldFields = new Set(oldSection.fields);
      const newFields = new Set(newSection.fields.map((fieldKey) => renamesForRecord.get(fieldKey) ?? fieldKey));
      for (const fieldKey of [...oldFields].sort()) if (!newFields.has(fieldKey)) add(`forms.${key}.sections.${sectionKey}.fields.${fieldKey}`, "incompatible", "Field removed from form section.");
      for (const fieldKey of [...newFields].sort()) if (!oldFields.has(fieldKey)) add(`forms.${key}.sections.${sectionKey}.fields.${fieldKey}`, "additive", "Field added to form section.");
    }
  }
}

function compareRoles(previous: NeoApplicationDefinition, candidate: NeoApplicationDefinition, add: (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string) => void): void {
  const oldRoles = new Map(previous.roles.map((role) => [role.key, role]));
  const newRoles = new Map(candidate.roles.map((role) => [role.key, role]));
  for (const key of [...oldRoles.keys()].sort()) if (!newRoles.has(key)) add(`roles.${key}`, "incompatible", "Role was removed.");
  for (const key of [...newRoles.keys()].sort()) if (!oldRoles.has(key)) add(`roles.${key}`, "additive", "Role was added.");
  for (const key of [...oldRoles.keys()].sort()) {
    const oldRole = oldRoles.get(key)!;
    const newRole = newRoles.get(key);
    if (!newRole) continue;
    const oldPermissions = new Set(oldRole.permissions);
    const newPermissions = new Set(newRole.permissions);
    for (const permission of oldPermissions) if (!newPermissions.has(permission)) add(`roles.${key}.permissions.${permission}`, "incompatible", "Role permission was removed.");
    for (const permission of newPermissions) if (!oldPermissions.has(permission)) add(`roles.${key}.permissions.${permission}`, "additive", "Role permission was added.");
    if (oldRole.name !== newRole.name) add(`roles.${key}.name`, "compatible", "Role name changed.");
  }
}

function compareWorkflow(previous: NeoApplicationDefinition, candidate: NeoApplicationDefinition, add: (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string) => void): void {
  const oldApprovals = new Map((previous.workflow.approvals ?? []).map((policy) => [policy.recordKey, policy]));
  const newApprovals = new Map((candidate.workflow.approvals ?? []).map((policy) => [policy.recordKey, policy]));
  for (const [key, policy] of oldApprovals) {
    if (stableJson(policy) !== stableJson(newApprovals.get(key))) {
      add(`workflow.approvals.${key}`, "incompatible", "Approval policy changed or was removed.");
    }
  }
  for (const key of newApprovals.keys()) {
    if (!oldApprovals.has(key)) add(`workflow.approvals.${key}`, "additive", "Approval policy was added for future versions.");
  }
  if (previous.workflow.initialStage !== candidate.workflow.initialStage) add("workflow.initialStage", "incompatible", "Initial workflow stage changed.");
  const oldStages = new Map(previous.workflow.stages.map((stage) => [stage.key, stage]));
  const newStages = new Map(candidate.workflow.stages.map((stage) => [stage.key, stage]));
  for (const key of [...oldStages.keys()].sort()) if (!newStages.has(key)) add(`workflow.stages.${key}`, "incompatible", "Workflow stage was removed.");
  for (const key of [...newStages.keys()].sort()) if (!oldStages.has(key)) add(`workflow.stages.${key}`, "additive", "Workflow stage was added.");
  for (const key of [...oldStages.keys()].sort()) {
    const oldStage = oldStages.get(key)!;
    const newStage = newStages.get(key);
    if (!newStage) continue;
    if (oldStage.kind !== newStage.kind) add(`workflow.stages.${key}.kind`, "incompatible", "Workflow stage kind changed.");
    const oldTransitions = new Map(oldStage.transitions.map((transition) => [transition.key, transition]));
    const newTransitions = new Map(newStage.transitions.map((transition) => [transition.key, transition]));
    for (const transitionKey of [...oldTransitions.keys()].sort()) {
      if (!newTransitions.has(transitionKey)) add(`workflow.stages.${key}.transitions.${transitionKey}`, "incompatible", "Workflow transition was removed.");
      else if (stableJson({ ...oldTransitions.get(transitionKey), label: undefined }) !== stableJson({ ...newTransitions.get(transitionKey), label: undefined })) {
        add(`workflow.stages.${key}.transitions.${transitionKey}`, "incompatible", "Workflow transition changed.");
      }
    }
    for (const transitionKey of [...newTransitions.keys()].sort()) {
      if (!oldTransitions.has(transitionKey)) add(`workflow.stages.${key}.transitions.${transitionKey}`, "additive", "Workflow transition was added.");
    }
  }
}

function compareCapacity(previous: NeoApplicationDefinition, candidate: NeoApplicationDefinition, add: (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string) => void): void {
  const { registrationClosesAt: previousDeadline, ...previousPolicy } = previous.capacity;
  const { registrationClosesAt: candidateDeadline, ...candidatePolicy } = candidate.capacity;
  if (stableJson(previousPolicy) !== stableJson(candidatePolicy)) add("capacity", "incompatible", "Capacity policy changed.");
  if (previousDeadline !== candidateDeadline) add("capacity.registrationClosesAt", "compatible", "Default deadline for new programme instances changed.");
}

function comparePayments(previous: NeoApplicationDefinition, candidate: NeoApplicationDefinition, add: (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string) => void): void {
  if (previous.payments.currency !== candidate.payments.currency) add("payments.currency", "incompatible", "Payment currency changed.");
  const oldRules = new Map(previous.payments.rules.map((rule) => [rule.key, rule]));
  const newRules = new Map(candidate.payments.rules.map((rule) => [rule.key, rule]));
  for (const key of [...oldRules.keys()].sort()) {
    const newRule = newRules.get(key);
    if (!newRule) add(`payments.rules.${key}`, "incompatible", "Payment rule was removed.");
    else if (stableJson(oldRules.get(key)) !== stableJson(newRule)) add(`payments.rules.${key}`, "incompatible", "Payment rule changed.");
  }
  for (const key of [...newRules.keys()].sort()) if (!oldRules.has(key)) add(`payments.rules.${key}`, "additive", "Payment rule was added.");
}

function compareSimpleKeyedCollection<T extends { key: string }>(collection: string, previous: T[], candidate: T[], add: (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string) => void): void {
  const oldMap = new Map(previous.map((item) => [item.key, item]));
  const newMap = new Map(candidate.map((item) => [item.key, item]));
  for (const key of [...oldMap.keys()].sort()) {
    const newItem = newMap.get(key);
    if (!newItem) add(`${collection}.${key}`, "incompatible", `${collection} item was removed.`);
    else if (stableJson(oldMap.get(key)) !== stableJson(newItem)) add(`${collection}.${key}`, "incompatible", `${collection} item changed.`);
  }
  for (const key of [...newMap.keys()].sort()) if (!oldMap.has(key)) add(`${collection}.${key}`, "additive", `${collection} item was added.`);
}

function comparePages(previous: NeoApplicationDefinition, candidate: NeoApplicationDefinition, add: (path: string, kind: NeoApplicationCompatibilityChange["kind"], description: string) => void): void {
  const oldPages = new Map(previous.pages.map((page) => [page.key, page]));
  const newPages = new Map(candidate.pages.map((page) => [page.key, page]));
  for (const key of [...oldPages.keys()].sort()) {
    const newPage = newPages.get(key);
    if (!newPage) add(`pages.${key}`, "incompatible", "Page was removed.");
    else if (stableJson(oldPages.get(key)) !== stableJson(newPage)) add(`pages.${key}`, "incompatible", "Page structure changed.");
  }
  for (const key of [...newPages.keys()].sort()) if (!oldPages.has(key)) add(`pages.${key}`, "additive", "Page was added.");
}

function validateRenameMappings(previous: NeoApplicationDefinition, candidate: NeoApplicationDefinition, mappings: NeoApplicationDefinitionRenameMapping[]): NeoApplicationDefinitionRenameMapping[] {
  if (!Array.isArray(mappings) || mappings.length > 100) throw new NeoApplicationLifecycleError("invalid_mapping", "Rename mappings must be a bounded array.");
  const oldRecords = new Map(previous.records.map((record) => [record.key, record]));
  const newRecords = new Map(candidate.records.map((record) => [record.key, record]));
  const seenFrom = new Set<string>();
  const seenTo = new Set<string>();
  const result: NeoApplicationDefinitionRenameMapping[] = [];
  for (const raw of mappings) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new NeoApplicationLifecycleError("invalid_mapping", "Rename mapping must be an object.");
    assertKnownKeys(raw as object, new Set(["recordKey", "fromFieldKey", "toFieldKey"]), "Rename mapping");
    const recordKey = requiredKey(raw.recordKey, "Rename mapping record key");
    const fromFieldKey = requiredKey(raw.fromFieldKey, "Rename mapping source field");
    const toFieldKey = requiredKey(raw.toFieldKey, "Rename mapping target field");
    const oldRecord = oldRecords.get(recordKey);
    const newRecord = newRecords.get(recordKey);
    if (!oldRecord || !newRecord) throw new NeoApplicationLifecycleError("invalid_mapping", `Rename mapping references unknown record: ${recordKey}.`);
    const oldField = oldRecord.fields.find((field) => field.key === fromFieldKey);
    const newField = newRecord.fields.find((field) => field.key === toFieldKey);
    if (!oldField) throw new NeoApplicationLifecycleError("invalid_mapping", `Rename mapping source field does not exist: ${recordKey}.${fromFieldKey}.`);
    if (!newField) throw new NeoApplicationLifecycleError("invalid_mapping", `Rename mapping target field does not exist: ${recordKey}.${toFieldKey}.`);
    if (oldField.type !== newField.type) throw new NeoApplicationLifecycleError("invalid_mapping", `Rename mapping cannot change field type: ${recordKey}.${fromFieldKey} -> ${toFieldKey}.`);
    if (fromFieldKey === toFieldKey) throw new NeoApplicationLifecycleError("invalid_mapping", "Rename mapping source and target fields must differ.");
    if (newRecord.fields.some((field) => field.key === fromFieldKey)) throw new NeoApplicationLifecycleError("invalid_mapping", `Renamed source field still exists in candidate: ${recordKey}.${fromFieldKey}.`);
    const fromId = `${recordKey}:${fromFieldKey}`;
    const toId = `${recordKey}:${toFieldKey}`;
    if (seenFrom.has(fromId) || seenTo.has(toId)) throw new NeoApplicationLifecycleError("invalid_mapping", "Rename mappings must be one-to-one.");
    seenFrom.add(fromId);
    seenTo.add(toId);
    result.push({ recordKey, fromFieldKey, toFieldKey });
  }
  return result.sort((left, right) => left.recordKey.localeCompare(right.recordKey) || left.fromFieldKey.localeCompare(right.fromFieldKey));
}

async function requireTenantContext(db: AppDatabase, actorUserId: string, workspaceId: string, permission: "workspace.read" | "programme.manage") {
  try {
    return await resolveNeoCoreTenantContext(db, { actorUserId, workspaceId, permission });
  } catch (error) {
    if (error instanceof NeoTenantIsolationError) throw new NeoApplicationLifecycleError(error.code, error.message);
    throw error;
  }
}

function compileOrThrow(
  definition: unknown, compile = compileNeoApplicationDefinition,
): ReturnType<typeof compileNeoApplicationDefinition> {
  try {
    return compile(definition);
  } catch (error) {
    if (error instanceof NeoApplicationDefinitionError) throw new NeoApplicationLifecycleError("invalid_input", `${error.code} at ${error.path}: ${error.message}`);
    throw error;
  }
}

function compileStoredDefinition(json: string, expectedDigest: string): ReturnType<typeof compileNeoApplicationDefinition> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new NeoApplicationLifecycleError("integrity_error", "Stored draft definition is not valid JSON.");
  }
  const compiled = compileOrThrow(parsed);
  if (compiled.digestSha256 !== expectedDigest) throw new NeoApplicationLifecycleError("integrity_error", "Stored draft definition digest does not match its content.");
  return compiled;
}

function parseStoredDefinition(json: string): NeoApplicationDefinition {
  try {
    return JSON.parse(json) as NeoApplicationDefinition;
  } catch {
    throw new NeoApplicationLifecycleError("integrity_error", "Stored application definition is not valid JSON.");
  }
}

function compileStoredVersionRow(row: VersionRow): NeoApplicationReplayResult {
  const parsed = parseStoredDefinition(row.definition_json);
  let compiled: ReturnType<typeof compileNeoApplicationDefinition>;
  try {
    compiled = compileNeoApplicationDefinition(parsed);
  } catch (error) {
    if (error instanceof NeoApplicationDefinitionError) throw new NeoApplicationLifecycleError("integrity_error", `Stored application version definition is invalid: ${error.message}`);
    throw error;
  }
  if (compiled.digestSha256 !== row.digest_sha256 || compiled.canonicalJson !== row.definition_json || compiled.definition.contractVersion !== row.contract_version) {
    throw new NeoApplicationLifecycleError("integrity_error", "Stored application version failed digest integrity verification.");
  }
  return { version: mapVersionRow(row), compiled };
}

async function loadDefinitionRow(db: AppDatabase, workspaceId: string, definitionId: string): Promise<DefinitionRow> {
  const row = await db.queryOne<DefinitionRow>("SELECT * FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2", [workspaceId, definitionId]);
  if (!row) throw new NeoApplicationLifecycleError("not_found", "Application definition not found.");
  return row;
}

async function loadVersionRow(db: AppDatabase, workspaceId: string, versionId: string): Promise<VersionRow> {
  const row = await db.queryOne<VersionRow>("SELECT * FROM neo_application_definition_versions WHERE workspace_id = $1 AND id = $2", [workspaceId, versionId]);
  if (!row) throw new NeoApplicationLifecycleError("not_found", "Application version not found.");
  return row;
}

async function loadLatestVersion(db: AppDatabase, workspaceId: string, definitionId: string): Promise<VersionRow | undefined> {
  const row = await db.queryOne<VersionRow>(
    "SELECT * FROM neo_application_definition_versions WHERE workspace_id = $1 AND definition_id = $2 ORDER BY version_number DESC LIMIT 1",
    [workspaceId, definitionId],
  );
  return row;
}

function mapDefinitionRow(row: DefinitionRow): NeoApplicationDefinitionRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    key: row.key,
    name: row.name,
    status: row.status,
    draftDigestSha256: row.draft_digest_sha256,
    ...(row.latest_version_id ? { latestVersionId: row.latest_version_id } : {}),
    createdByUserId: row.created_by_user_id,
    updatedByUserId: row.updated_by_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.retired_at ? { retiredAt: row.retired_at } : {}),
  };
}

function mapVersionRow(row: VersionRow): NeoApplicationDefinitionVersionRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    definitionId: row.definition_id,
    versionNumber: row.version_number,
    contractVersion: row.contract_version,
    digestSha256: row.digest_sha256,
    definition: parseStoredDefinition(row.definition_json),
    canonicalJson: row.definition_json,
    publishedByUserId: row.published_by_user_id,
    publishedAt: row.published_at,
  };
}

function definitionAuditSnapshot(record: NeoApplicationDefinitionRecord): Record<string, unknown> {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    key: record.key,
    name: record.name,
    status: record.status,
    draftDigestSha256: record.draftDigestSha256,
    ...(record.latestVersionId ? { latestVersionId: record.latestVersionId } : {}),
    ...(record.retiredAt ? { retiredAt: record.retiredAt } : {}),
  };
}

function assertKnownKeys(input: object, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new NeoApplicationLifecycleError("invalid_input", `${label} cannot set unknown field: ${key}.`);
  }
}

function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new NeoApplicationLifecycleError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) throw new NeoApplicationLifecycleError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  return trimmed;
}

function requiredKey(value: unknown, label: string): string {
  const text = requiredText(value, label, 64);
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(text)) throw new NeoApplicationLifecycleError("invalid_input", `${label} must be a lowercase key.`);
  return text;
}

function digestValue(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new NeoApplicationLifecycleError("invalid_input", `${label} must be a 64-character lowercase SHA-256 hex digest.`);
  return value;
}

function validatePathList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 500) throw new NeoApplicationLifecycleError("invalid_input", "Acknowledged paths must be a bounded array.");
  const paths = value.map((item) => requiredText(item, "Acknowledged path", 300));
  const sorted = [...new Set(paths)].sort();
  if (sorted.length !== paths.length) throw new NeoApplicationLifecycleError("invalid_input", "Acknowledged paths must be unique.");
  if (sorted.some((path, index) => path !== paths[index])) throw new NeoApplicationLifecycleError("invalid_input", "Acknowledged paths must be sorted.");
  return paths;
}

function validateNow(value: unknown): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoApplicationLifecycleError("invalid_input", "Timestamp must be an ISO date string.");
  return new Date(value).toISOString();
}

function stableJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).filter((key) => object[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isUniqueViolation(error: unknown): boolean {
  const typed = error as { code?: string; message?: string };
  return typed?.code === "23505" || /unique constraint|unique violation/i.test(typed?.message ?? "");
}
