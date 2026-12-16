import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import type { NeoApplicationDefinition, NeoFieldDefinition, NeoFieldType, NeoRecordDefinition } from "./application-definition";
import { loadNeoApplicationDefinitionVersion, NeoApplicationLifecycleError } from "./application-lifecycle";
import { NeoTenantIsolationError, resolveNeoCoreTenantContext, type NeoTenantIsolationErrorCode } from "./tenant-isolation";
import { insertNeoCoreAuditLog } from "./workspace-audit";

export const NEO_GENERIC_RECORD_ACTIONS = {
  created: "neo.record.created",
  updated: "neo.record.updated",
  archived: "neo.record.archived",
  restored: "neo.record.restored",
  relationshipAdded: "neo.record.relationship_added",
  relationshipRemoved: "neo.record.relationship_removed",
  importCommitted: "neo.record_import.committed",
  exported: "neo.record.exported",
} as const;

export type NeoGenericRecord = {
  id: string; workspaceId: string; instanceId: string; recordType: string; data: Record<string, unknown>;
  archivedAt?: string; createdByUserId: string; updatedByUserId: string; createdAt: string; updatedAt: string;
};
export type NeoRecordHistoryEntry = {
  id: string; workspaceId: string; instanceId: string; recordId: string; revision: number;
  action: string; actorUserId: string; before?: Record<string, unknown>; after: Record<string, unknown>; createdAt: string;
};
export type NeoRecordRelationship = {
  id: string; workspaceId: string; instanceId: string; fromRecordId: string; fieldKey: string;
  toRecordId: string; createdByUserId: string; createdAt: string;
};
export type NeoRecordFilter = { field: string; op: "eq" | "not_eq" | "contains" | "in" | "gte" | "lte"; value: unknown };
export type NeoRecordQueryInput = {
  actorUserId: string; workspaceId: string; instanceId: string; recordType: string;
  filters?: NeoRecordFilter[]; sort?: { field: string; direction?: "asc" | "desc" };
  groupBy?: string; limit?: number; offset?: number; includeArchived?: boolean;
};
export type NeoRecordQueryResult = {
  records: NeoGenericRecord[]; total: number; limit: number; offset: number;
  groups?: Array<{ key: string; count: number }>;
};
export type NeoCsvImportPreview = {
  importId: string; status: "preview"; digestSha256: string; rowCount: number; validRowCount: number;
  errors: Array<{ row: number; field?: string; message: string }>;
  duplicateRows: Array<{ row: number; duplicateOfRow?: number; reason: string }>;
  canCommit: boolean;
};
export type NeoCsvImportResult = {
  importId: string; status: "committed"; duplicate: boolean; recordIds: string[]; importedCount: number; digestSha256: string;
};
export type NeoGenericRecordErrorCode = NeoTenantIsolationErrorCode | "conflict" | "validation_failed" | "duplicate" | "relationship_invalid" | "import_invalid" | "limit_exceeded" | "integrity_error";
export class NeoGenericRecordError extends Error {
  constructor(public readonly code: NeoGenericRecordErrorCode, message: string) {
    super(message);
    this.name = "NeoGenericRecordError";
  }
}

type RecordRow = {
  id: string; workspace_id: string; instance_id: string; record_type: string; data_json: string;
  duplicate_fields_json: string | null; duplicate_key: string | null;
  archived_at: string | null; created_by_user_id: string; updated_by_user_id: string; created_at: string; updated_at: string;
};
type HistoryRow = {
  id: string; workspace_id: string; instance_id: string; record_id: string; revision: number;
  action: string; actor_user_id: string; before_json: string | null; after_json: string; created_at: string;
};
type RelationshipRow = {
  id: string; workspace_id: string; instance_id: string; from_record_id: string; field_key: string;
  to_record_id: string; created_by_user_id: string; created_at: string;
};
type ImportRow = {
  id: string; workspace_id: string; instance_id: string; record_type: string; idempotency_key: string;
  source_digest_sha256: string; status: "preview" | "committed" | "failed"; preview_json: string;
  result_json: string | null; created_by_user_id: string; created_at: string; updated_at: string;
};
type InstanceRow = { id: string; workspace_id: string; definition_id: string; version_id: string; status: string };

// Record payload cap: the serialized data JSON may not exceed 128 KiB (131,072 UTF-8 bytes),
// measured in bytes here and enforced with the matching octet_length CHECK in migration 123.
const MAX_RECORD_BYTES = 131_072;
const MAX_QUERY_ROWS = 5000;
const MAX_EXPORT_ROWS = 5000;
const MAX_IMPORT_ROWS = 2000;
const MAX_IMPORT_BYTES = 1_000_000;
const MAX_BULK_IDS = 100;
const MAX_INITIAL_LINK_TARGETS = 100;
const MAX_TEXT_LENGTH = 10_000;
// CSV parser cell limit: must accommodate the largest value validation accepts (MAX_TEXT_LENGTH)
// plus quoting (2x for doubled quotes + 2 quote chars) and the neutralization prefix (1), with margin.
const MAX_CSV_CELL_CHARS = MAX_TEXT_LENGTH * 2 + 1024;
const FILTER_OPS = ["eq", "not_eq", "contains", "in", "gte", "lte"] as const;

type NeoGenericRecordPermission = "programme.read" | "programme.manage";

// Records are read through the programme-level permission (not workspace.read): a role that can
// manage a programme instance can read/write its records, while one holding only workspace.read
// is denied. Mutations and import additionally require programme.manage. The tenant context is
// always resolved server-side (resolveNeoCoreTenantContext) and never trusts client-supplied
// workspace/identity fields.
function requireContext(db: AppDatabase, actorUserId: string, workspaceId: string, permission: NeoGenericRecordPermission) {
  return resolveNeoCoreTenantContext(db, { actorUserId, workspaceId, permission }).catch((error: unknown) => {
    if (error instanceof NeoTenantIsolationError) throw new NeoGenericRecordError(error.code, error.message);
    throw error;
  });
}

export function validateRecordData(definition: NeoApplicationDefinition, recordType: string, data: unknown): Record<string, unknown> {
  const record = definition.records.find((candidate) => candidate.key === recordType);
  if (!record) throw new NeoGenericRecordError("validation_failed", `Unknown record type: ${recordType}.`);
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new NeoGenericRecordError("validation_failed", "Record data must be an object.");
  const fieldMap = new Map(record.fields.map((field) => [field.key, field]));
  const source = data as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!fieldMap.has(key)) throw new NeoGenericRecordError("validation_failed", `Unknown field for record ${recordType}: ${key}.`);
  }
  const normalized: Record<string, unknown> = {};
  for (const field of record.fields) {
    // Reference fields are never part of inline record data: they are satisfied through initial
    // links on create or linkRecordRelationships. An absent/null/blank value is ignored; any other
    // inline value is rejected rather than silently dropped.
    if (field.type === "reference") {
      const inline = source[field.key];
      if (inline !== undefined && inline !== null && !(typeof inline === "string" && inline.trim() === "")) {
        throw new NeoGenericRecordError("validation_failed", `Field ${field.key} is a relationship; provide it via initial links or linkRecordRelationships instead of an inline value.`);
      }
      continue;
    }
    const present = Object.prototype.hasOwnProperty.call(source, field.key);
    const value = present ? source[field.key] : undefined;
    // Empty and whitespace-only text-like values are canonicalized as ABSENT, so an optional ""
    // is stored as absent and a required "" is rejected as missing (matching the CSV empty-cell
    // path, where an empty cell is already absent), keeping export/import round-trips lossless.
    if (!present || value === undefined || value === null || isBlankTextValue(field, value)) {
      if (field.required) throw new NeoGenericRecordError("validation_failed", `Field ${field.key} is required.`);
      continue;
    }
    normalized[field.key] = validateFieldValue(field, value);
  }
  const serialized = JSON.stringify(normalized);
  if (Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) throw new NeoGenericRecordError("validation_failed", "Record data is too large.");
  return normalized;
}

// String-scalar field types for which an empty or whitespace-only value means "absent" rather
// than a stored empty string. number/boolean/multi_select/file_upload/reference are never blank.
const BLANK_AS_ABSENT_FIELD_TYPES: ReadonlySet<NeoFieldType> = new Set(["text", "long_text", "identifier", "email", "phone", "select", "date"]);
function isBlankTextValue(field: NeoFieldDefinition, value: unknown): boolean {
  return BLANK_AS_ABSENT_FIELD_TYPES.has(field.type) && typeof value === "string" && value.trim() === "";
}

function validateFieldValue(field: NeoFieldDefinition, value: unknown): unknown {
  const label = `Field ${field.key}`;
  if (field.type === "text" || field.type === "long_text" || field.type === "identifier") {
    if (typeof value !== "string") throw new NeoGenericRecordError("validation_failed", `${label} must be text.`);
    if (value.length > MAX_TEXT_LENGTH) throw new NeoGenericRecordError("validation_failed", `${label} is too long.`);
    if (field.minLength !== undefined && value.length < field.minLength) throw new NeoGenericRecordError("validation_failed", `${label} is shorter than ${field.minLength} characters.`);
    if (field.maxLength !== undefined && value.length > field.maxLength) throw new NeoGenericRecordError("validation_failed", `${label} exceeds ${field.maxLength} characters.`);
    if (field.type === "identifier") {
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(value)) throw new NeoGenericRecordError("validation_failed", `${label} is not a valid identifier.`);
      if (field.identifierPrefix && !value.startsWith(field.identifierPrefix)) throw new NeoGenericRecordError("validation_failed", `${label} must start with ${field.identifierPrefix}.`);
    }
    return value;
  }
  if (field.type === "email") {
    if (typeof value !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) || value.length > 320) throw new NeoGenericRecordError("validation_failed", `${label} must be a valid email address.`);
    if (field.minLength !== undefined && value.length < field.minLength) throw new NeoGenericRecordError("validation_failed", `${label} is shorter than ${field.minLength} characters.`);
    if (field.maxLength !== undefined && value.length > field.maxLength) throw new NeoGenericRecordError("validation_failed", `${label} exceeds ${field.maxLength} characters.`);
    return value;
  }
  if (field.type === "phone") {
    if (typeof value !== "string" || !/^\+?[0-9][0-9\s-]{6,24}$/.test(value)) throw new NeoGenericRecordError("validation_failed", `${label} must be a valid phone number.`);
    if (field.minLength !== undefined && value.length < field.minLength) throw new NeoGenericRecordError("validation_failed", `${label} is shorter than ${field.minLength} characters.`);
    if (field.maxLength !== undefined && value.length > field.maxLength) throw new NeoGenericRecordError("validation_failed", `${label} exceeds ${field.maxLength} characters.`);
    return value;
  }
  if (field.type === "date") {
    const day = typeof value === "string" ? value.slice(0, 10) : "";
    const parsedDay = Date.parse(day);
    // Date.parse rolls some impossible dates into the following month.
    if (typeof value !== "string" || !Number.isFinite(parsedDay) || new Date(parsedDay).toISOString().slice(0, 10) !== day || !Number.isFinite(Date.parse(value))) {
      throw new NeoGenericRecordError("validation_failed", `${label} must be a valid date.`);
    }
    return value;
  }
  if (field.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new NeoGenericRecordError("validation_failed", `${label} must be a number.`);
    if (field.min !== undefined && value < field.min) throw new NeoGenericRecordError("validation_failed", `${label} must be at least ${field.min}.`);
    if (field.max !== undefined && value > field.max) throw new NeoGenericRecordError("validation_failed", `${label} must be at most ${field.max}.`);
    return value;
  }
  if (field.type === "select") {
    if (typeof value !== "string" || !(field.options ?? []).some((option) => option.value === value)) throw new NeoGenericRecordError("validation_failed", `${label} is not an allowed option.`);
    return value;
  }
  if (field.type === "multi_select") {
    if (!Array.isArray(value) || value.length === 0 || value.length > (field.options?.length ?? 0)) throw new NeoGenericRecordError("validation_failed", `${label} must be a non-empty option list.`);
    const allowed = new Set((field.options ?? []).map((option) => option.value));
    const unique = new Set<string>();
    for (const item of value) {
      if (typeof item !== "string" || !allowed.has(item)) throw new NeoGenericRecordError("validation_failed", `${label} contains an invalid option.`);
      unique.add(item);
    }
    if (unique.size !== value.length) throw new NeoGenericRecordError("validation_failed", `${label} options must be unique.`);
    return [...unique].sort();
  }
  if (field.type === "boolean") {
    if (typeof value !== "boolean") throw new NeoGenericRecordError("validation_failed", `${label} must be a boolean.`);
    return value;
  }
  if (field.type === "file_upload") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new NeoGenericRecordError("validation_failed", `${label} must be an upload descriptor.`);
    const upload = value as Record<string, unknown>;
    for (const key of Object.keys(upload)) if (!["name", "mimeType", "sizeBytes"].includes(key)) throw new NeoGenericRecordError("validation_failed", `${label} has an unknown upload field: ${key}.`);
    if (typeof upload.name !== "string" || !upload.name.trim() || upload.name.length > 240) throw new NeoGenericRecordError("validation_failed", `${label} upload name is invalid.`);
    if (typeof upload.mimeType !== "string" || !(field.allowedMimeTypes ?? []).includes(upload.mimeType)) throw new NeoGenericRecordError("validation_failed", `${label} upload MIME type is not allowed.`);
    if (typeof upload.sizeBytes !== "number" || !Number.isInteger(upload.sizeBytes) || upload.sizeBytes <= 0 || (field.maxFileSizeBytes !== undefined && upload.sizeBytes > field.maxFileSizeBytes)) throw new NeoGenericRecordError("validation_failed", `${label} upload size is invalid.`);
    return { name: upload.name.trim(), mimeType: upload.mimeType, sizeBytes: upload.sizeBytes };
  }
  if (field.type === "reference") {
    // Defensive guard: validateRecordData rejects inline reference values before reaching here.
    throw new NeoGenericRecordError("validation_failed", `${label} is a relationship; provide it via initial links or linkRecordRelationships instead of an inline value.`);
  }
  throw new NeoGenericRecordError("validation_failed", `${label} has an unsupported field type.`);
}

export async function createGenericRecord(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; recordType: string; data: Record<string, unknown>;
  duplicateFields?: string[]; links?: Record<string, string[]>; now?: string;
}): Promise<NeoGenericRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "recordType", "data", "duplicateFields", "links", "now"]), "Record creation");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const recordType = requiredKey(input.recordType, "Record type");
  const now = validateNow(input.now);
  const id = randomUUID();
  try {
    return await db.transaction(async (transaction) => {
      const instance = await lockInstance(transaction, context.workspaceId, instanceId);
      if (instance.status === "archived") throw new NeoGenericRecordError("conflict", "Programme instance is archived.");
      const definition = await loadDefinition(transaction, context.workspaceId, instance.version_id);
      const data = validateRecordData(definition, recordType, input.data);
      const duplicateFields = validateDuplicateFields(definition, recordType, input.duplicateFields);
      const fieldMap = recordFieldMap(definition, recordType);
      const initialLinks = validateInitialLinks(definition, recordType, input.links);
      assertRequiredReferencesSatisfied(definition, recordType, initialLinks);
      if (duplicateFields.length > 0) {
        await lockDuplicateScope(transaction, context.workspaceId, instanceId, recordType);
        await assertNotDuplicate(transaction, context.workspaceId, instanceId, recordType, data, duplicateFields, fieldMap);
      }
      const duplicateFieldsJson = duplicateFields.length > 0 ? JSON.stringify(duplicateFields) : null;
      const duplicateKeyValue = duplicateFields.length > 0 ? duplicateKey(data, duplicateFields, fieldMap) : null;
      await transaction.execute(
        `INSERT INTO neo_records (id, workspace_id, instance_id, record_type, data_json, duplicate_fields_json, duplicate_key, archived_at, created_by_user_id, updated_by_user_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $8, $9, $9)`,
        [id, context.workspaceId, instanceId, recordType, JSON.stringify(data), duplicateFieldsJson, duplicateKeyValue, context.actorUserId, now],
      );
      const record = mapRecordRow(await loadRecordRow(transaction, context.workspaceId, id));
      await appendHistory(transaction, record, "created", context.actorUserId, null, data, now);
      await auditRecord(transaction, context.actorUserId, context.workspaceId, NEO_GENERIC_RECORD_ACTIONS.created, record);
      await insertInitialLinks(transaction, context, instanceId, definition, record, initialLinks, now);
      return record;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new NeoGenericRecordError("conflict", "A record with the same identity already exists.");
    if (isRetryConflict(error)) throw new NeoGenericRecordError("conflict", "Concurrent modification conflict; retry the operation.");
    throw error;
  }
}

export async function updateGenericRecord(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; recordId: string; data: Record<string, unknown>; now?: string;
}): Promise<NeoGenericRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "recordId", "data", "now"]), "Record update");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const recordId = requiredText(input.recordId, "Record id", 200);
  const now = validateNow(input.now);
  try {
    return await db.transaction(async (transaction) => {
      // Global lock order: resolve the owning instance, lock it, then lock the record row. This
      // matches create/link (instance -> record) and prevents the record->instance inversion.
      const probe = await loadRecordRow(transaction, context.workspaceId, recordId);
      const instance = await lockInstance(transaction, context.workspaceId, probe.instance_id);
      if (instance.status === "archived") throw new NeoGenericRecordError("conflict", "Programme instance is archived.");
      const row = await loadRecordRowForUpdate(transaction, context.workspaceId, recordId);
      const before = mapRecordRow(row);
      if (before.archivedAt) throw new NeoGenericRecordError("conflict", "Archived records are immutable except explicit restore.");
      const definition = await loadDefinition(transaction, context.workspaceId, instance.version_id);
      const data = validateRecordData(definition, before.recordType, input.data);
      const dataJson = JSON.stringify(data);
      if (dataJson === row.data_json) return before; // Idempotent retry: no write, no history, no audit.
      // Re-run the record's own duplicate rule so updates cannot bypass duplicate-key enforcement.
      const duplicateFields = parseDuplicateFields(row.duplicate_fields_json);
      const fieldMap = recordFieldMap(definition, before.recordType);
      if (duplicateFields.length > 0) {
        await lockDuplicateScope(transaction, context.workspaceId, before.instanceId, before.recordType);
        const existing = await findDuplicate(transaction, context.workspaceId, before.instanceId, before.recordType, data, duplicateFields, fieldMap);
        if (existing && existing.id !== recordId) throw new NeoGenericRecordError("duplicate", "A record with the same duplicate key already exists.");
      }
      const duplicateKeyValue = duplicateFields.length > 0 ? duplicateKey(data, duplicateFields, fieldMap) : null;
      await transaction.execute(
        "UPDATE neo_records SET data_json = $1, duplicate_key = $2, updated_by_user_id = $3, updated_at = $4 WHERE workspace_id = $5 AND id = $6",
        [dataJson, duplicateKeyValue, context.actorUserId, now, context.workspaceId, recordId],
      );
      const updated = mapRecordRow(await loadRecordRow(transaction, context.workspaceId, recordId));
      await appendHistory(transaction, updated, "updated", context.actorUserId, before.data, data, now);
      await auditRecord(transaction, context.actorUserId, context.workspaceId, NEO_GENERIC_RECORD_ACTIONS.updated, updated);
      return updated;
    });
  } catch (error) {
    if (isUniqueViolation(error) || isRetryConflict(error)) throw new NeoGenericRecordError("conflict", "Concurrent modification conflict; retry the operation.");
    throw error;
  }
}

export async function getGenericRecord(db: AppDatabase, input: { actorUserId: string; workspaceId: string; recordId: string }): Promise<NeoGenericRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "recordId"]), "Record read");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.read");
  return mapRecordRow(await loadRecordRow(db, context.workspaceId, requiredText(input.recordId, "Record id", 200)));
}

export async function archiveGenericRecord(db: AppDatabase, input: { actorUserId: string; workspaceId: string; recordId: string; now?: string }): Promise<NeoGenericRecord> {
  return await setRecordArchived(db, input, true);
}

export async function restoreGenericRecord(db: AppDatabase, input: { actorUserId: string; workspaceId: string; recordId: string; now?: string }): Promise<NeoGenericRecord> {
  return await setRecordArchived(db, input, false);
}

async function setRecordArchived(db: AppDatabase, input: { actorUserId: string; workspaceId: string; recordId: string; now?: string }, archived: boolean): Promise<NeoGenericRecord> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "recordId", "now"]), "Record archive state");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const recordId = requiredText(input.recordId, "Record id", 200);
  const now = validateNow(input.now);
  try {
    return await db.transaction(async (transaction) => {
      // Global lock order: instance row first, then the record row.
      const probe = await loadRecordRow(transaction, context.workspaceId, recordId);
      const instance = await lockInstance(transaction, context.workspaceId, probe.instance_id);
      const row = await loadRecordRowForUpdate(transaction, context.workspaceId, recordId);
      const before = mapRecordRow(row);
      if (archived && before.archivedAt) return before;
      if (!archived && !before.archivedAt) return before;
      // Archived records are otherwise immutable; only an explicit transition mutates them, and
      // an archived instance rejects both archive and restore.
      if (instance.status === "archived") throw new NeoGenericRecordError("conflict", "Programme instance is archived.");
      if (!archived) await assertRestoreNotDuplicate(transaction, context.workspaceId, row, recordId);
      await transaction.execute(
        "UPDATE neo_records SET archived_at = $1, updated_by_user_id = $2, updated_at = $3 WHERE workspace_id = $4 AND id = $5",
        [archived ? now : null, context.actorUserId, now, context.workspaceId, recordId],
      );
      const updated = mapRecordRow(await loadRecordRow(transaction, context.workspaceId, recordId));
      await appendHistory(transaction, updated, archived ? "archived" : "restored", context.actorUserId, before.data, updated.data, now);
      await auditRecord(transaction, context.actorUserId, context.workspaceId, archived ? NEO_GENERIC_RECORD_ACTIONS.archived : NEO_GENERIC_RECORD_ACTIONS.restored, updated);
      return updated;
    });
  } catch (error) {
    if (isUniqueViolation(error) || isRetryConflict(error)) throw new NeoGenericRecordError("conflict", "Concurrent modification conflict; retry the operation.");
    throw error;
  }
}

export async function bulkSetRecordsArchived(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; recordIds: string[]; action: "archive" | "restore"; now?: string;
}): Promise<NeoGenericRecord[]> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "recordIds", "action", "now"]), "Bulk record archive");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const action = enumValue(input.action, "Bulk record action", ["archive", "restore"] as const);
  if (!Array.isArray(input.recordIds) || input.recordIds.length === 0 || input.recordIds.length > MAX_BULK_IDS) throw new NeoGenericRecordError("invalid_input", `Bulk record actions require 1-${MAX_BULK_IDS} record ids.`);
  const recordIds = [...new Set(input.recordIds.map((id) => requiredText(id, "Record id", 200)))].sort();
  const now = validateNow(input.now);
  // Resolve every record's owning instance before taking any lock and reject a mixed batch, so a
  // bulk call can never hold two different instance locks (which could deadlock against another
  // bulk call locking instances in the opposite order).
  const instanceId = await resolveSingleInstance(db, context.workspaceId, recordIds);
  try {
    return await db.transaction(async (transaction) => {
      // Global lock order: the single instance row first, then all record rows sorted by id.
      const instance = await lockInstance(transaction, context.workspaceId, instanceId);
      const lockedRows = await lockRecordRowsSorted(transaction, context.workspaceId, recordIds);
      const records: NeoGenericRecord[] = [];
      for (const recordId of recordIds) {
        const raw = lockedRows.get(recordId)!;
        const before = mapRecordRow(raw);
        if (action === "archive" && before.archivedAt) { records.push(before); continue; }
        if (action === "restore" && !before.archivedAt) { records.push(before); continue; }
        if (instance.status === "archived") throw new NeoGenericRecordError("conflict", "Programme instance is archived.");
        if (action === "restore") await assertRestoreNotDuplicate(transaction, context.workspaceId, raw, recordId);
        await transaction.execute(
          "UPDATE neo_records SET archived_at = $1, updated_by_user_id = $2, updated_at = $3 WHERE workspace_id = $4 AND id = $5",
          [action === "archive" ? now : null, context.actorUserId, now, context.workspaceId, recordId],
        );
        const updated = mapRecordRow(await loadRecordRow(transaction, context.workspaceId, recordId));
        await appendHistory(transaction, updated, action === "archive" ? "archived" : "restored", context.actorUserId, before.data, updated.data, now);
        await auditRecord(transaction, context.actorUserId, context.workspaceId, action === "archive" ? NEO_GENERIC_RECORD_ACTIONS.archived : NEO_GENERIC_RECORD_ACTIONS.restored, updated);
        records.push(updated);
      }
      return records;
    });
  } catch (error) {
    if (isUniqueViolation(error) || isRetryConflict(error)) throw new NeoGenericRecordError("conflict", "Concurrent modification conflict; retry the operation.");
    throw error;
  }
}

export async function queryGenericRecords(db: AppDatabase, input: NeoRecordQueryInput): Promise<NeoRecordQueryResult> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "recordType", "filters", "sort", "groupBy", "limit", "offset", "includeArchived"]), "Record query");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.read");
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const recordType = requiredKey(input.recordType, "Record type");
  const instance = await loadInstanceRow(db, context.workspaceId, instanceId);
  const definition = await loadDefinition(db, context.workspaceId, instance.version_id);
  const record = definition.records.find((candidate) => candidate.key === recordType);
  if (!record) throw new NeoGenericRecordError("validation_failed", `Unknown record type: ${recordType}.`);
  const fieldMap = new Map(record.fields.map((field) => [field.key, field]));
  const limit = input.limit === undefined ? 50 : integerValue(input.limit, "Query limit", 1, 100);
  const offset = input.offset === undefined ? 0 : integerValue(input.offset, "Query offset", 0, 10_000);
  const filters = input.filters === undefined ? [] : validateFilters(input.filters, fieldMap);
  const sort = validateSort(input.sort, fieldMap);
  if (input.groupBy !== undefined && !fieldMap.has(input.groupBy)) throw new NeoGenericRecordError("validation_failed", `Group field is not allowed: ${input.groupBy}.`);
  // One bounded snapshot: all candidate rows are read in a single statement, then filtered/sorted/
  // grouped in application code so the group counts and the paginated page share the same snapshot.
  const rows = await db.query<RecordRow>(
    `SELECT * FROM neo_records WHERE workspace_id = $1 AND instance_id = $2 AND record_type = $3${input.includeArchived ? "" : " AND archived_at IS NULL"} ORDER BY created_at ASC, id ASC LIMIT $4`,
    [context.workspaceId, instanceId, recordType, MAX_QUERY_ROWS + 1],
  );
  if (rows.length > MAX_QUERY_ROWS) throw new NeoGenericRecordError("limit_exceeded", "Record query exceeds the bounded result window.");
  let records = rows.map(mapRecordRow).filter((candidate) => filters.every((filter) => matchesFilter(candidate.data, filter)));
  const groups = input.groupBy ? buildGroups(records, input.groupBy) : undefined;
  if (sort) {
    const field = sort.field;
    const direction = sort.direction === "desc" ? -1 : 1;
    records = [...records].sort((left, right) => compareValues(sortValue(left, field), sortValue(right, field)) * direction);
  }
  const total = records.length;
  return { records: records.slice(offset, offset + limit), total, limit, offset, ...(groups ? { groups } : {}) };
}

export async function listRecordHistory(db: AppDatabase, input: { actorUserId: string; workspaceId: string; recordId: string }): Promise<NeoRecordHistoryEntry[]> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "recordId"]), "Record history read");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.read");
  const recordId = requiredText(input.recordId, "Record id", 200);
  await loadRecordRow(db, context.workspaceId, recordId);
  const rows = await db.query<HistoryRow>("SELECT * FROM neo_record_history WHERE workspace_id = $1 AND record_id = $2 ORDER BY revision ASC", [context.workspaceId, recordId]);
  return rows.map(mapHistoryRow);
}

export async function linkRecordRelationships(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; fromRecordId: string; fieldKey: string; toRecordId: string; now?: string;
}): Promise<NeoRecordRelationship> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "fromRecordId", "fieldKey", "toRecordId", "now"]), "Record relationship link");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const fromRecordId = requiredText(input.fromRecordId, "From record id", 200);
  const toRecordId = requiredText(input.toRecordId, "To record id", 200);
  const fieldKey = requiredKey(input.fieldKey, "Relationship field key");
  const now = validateNow(input.now);
  if (fromRecordId === toRecordId) throw new NeoGenericRecordError("relationship_invalid", "A record cannot relate to itself.");
  try {
    return await db.transaction(async (transaction) => {
      const instance = await lockInstance(transaction, context.workspaceId, instanceId);
      if (instance.status === "archived") throw new NeoGenericRecordError("conflict", "Programme instance is archived.");
      const definition = await loadDefinition(transaction, context.workspaceId, instance.version_id);
      // Lock both record rows in a single consistent order (sorted by id) after the instance lock.
      const recordRows = await lockRecordRowsSorted(transaction, context.workspaceId, [fromRecordId, toRecordId]);
      const from = mapRecordRow(recordRows.get(fromRecordId)!);
      const to = mapRecordRow(recordRows.get(toRecordId)!);
      if (from.instanceId !== instanceId || to.instanceId !== instanceId) throw new NeoGenericRecordError("not_found", "Record not found in programme instance.");
      if (from.archivedAt || to.archivedAt) throw new NeoGenericRecordError("conflict", "Archived records are immutable except explicit restore.");
      const recordDef = definition.records.find((candidate) => candidate.key === from.recordType);
      const field = recordDef?.fields.find((candidate) => candidate.key === fieldKey);
      if (!recordDef || !field || field.type !== "reference" || !field.referenceRecord) throw new NeoGenericRecordError("relationship_invalid", "Field is not a reference field on the record.");
      if (field.referenceRecord !== to.recordType) throw new NeoGenericRecordError("relationship_invalid", "Relationship target record type does not match the field definition.");
      return await writeRelationshipEdge(transaction, context.workspaceId, context.actorUserId, instanceId, from, fieldKey, toRecordId, now);
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      // A concurrent link of the same edge may race the pre-check; treat it as the existing edge.
      const existing = await db.queryOne<RelationshipRow>(
        "SELECT * FROM neo_record_relationships WHERE workspace_id = $1 AND instance_id = $2 AND from_record_id = $3 AND field_key = $4 AND to_record_id = $5",
        [context.workspaceId, instanceId, fromRecordId, fieldKey, toRecordId],
      );
      if (existing) return mapRelationshipRow(existing);
      throw new NeoGenericRecordError("conflict", "A relationship with the same identity already exists.");
    }
    if (isRetryConflict(error)) throw new NeoGenericRecordError("conflict", "Concurrent modification conflict; retry the operation.");
    throw error;
  }
}

export async function unlinkRecordRelationships(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; fromRecordId: string; fieldKey: string; toRecordId: string; now?: string;
}): Promise<NeoRecordRelationship> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "fromRecordId", "fieldKey", "toRecordId", "now"]), "Record relationship unlink");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const fromRecordId = requiredText(input.fromRecordId, "From record id", 200);
  const toRecordId = requiredText(input.toRecordId, "To record id", 200);
  const fieldKey = requiredKey(input.fieldKey, "Relationship field key");
  const now = validateNow(input.now);
  try {
    return await db.transaction(async (transaction) => {
      // Global lock order: instance row first, then the record rows (sorted by id), then the edge.
      const instance = await lockInstance(transaction, context.workspaceId, instanceId);
      if (instance.status === "archived") throw new NeoGenericRecordError("conflict", "Programme instance is archived.");
      const definition = await loadDefinition(transaction, context.workspaceId, instance.version_id);
      const recordRows = await lockRecordRowsSorted(transaction, context.workspaceId, [fromRecordId, toRecordId]);
      const from = mapRecordRow(recordRows.get(fromRecordId)!);
      const to = mapRecordRow(recordRows.get(toRecordId)!);
      if (from.instanceId !== instanceId || to.instanceId !== instanceId) throw new NeoGenericRecordError("not_found", "Record not found in programme instance.");
      if (from.archivedAt || to.archivedAt) throw new NeoGenericRecordError("conflict", "Archived records are immutable except explicit restore.");
      const previous = await transaction.queryOne<RelationshipRow>(
        "SELECT * FROM neo_record_relationships WHERE workspace_id = $1 AND instance_id = $2 AND from_record_id = $3 AND field_key = $4 AND to_record_id = $5 FOR UPDATE",
        [context.workspaceId, instanceId, fromRecordId, fieldKey, toRecordId],
      );
      if (!previous) throw new NeoGenericRecordError("not_found", "Relationship not found.");
      // Unlinking the last remaining edge of a required reference field would leave the record
      // unable to satisfy the required reference, so it is rejected before the delete.
      const fromDef = definition.records.find((candidate) => candidate.key === from.recordType);
      const refField = fromDef?.fields.find((candidate) => candidate.key === fieldKey);
      if (refField?.type === "reference" && refField.required) {
        const remaining = await transaction.queryOne<{ count: number }>(
          "SELECT COUNT(*) AS count FROM neo_record_relationships WHERE workspace_id = $1 AND instance_id = $2 AND from_record_id = $3 AND field_key = $4",
          [context.workspaceId, instanceId, fromRecordId, fieldKey],
        );
        if ((remaining?.count ?? 0) <= 1) throw new NeoGenericRecordError("validation_failed", `Field ${fieldKey} is required and cannot have its last link removed.`);
      }
      await transaction.execute("DELETE FROM neo_record_relationships WHERE workspace_id = $1 AND id = $2", [context.workspaceId, previous.id]);
      const descriptor = relationshipDescriptor(fieldKey, toRecordId);
      await appendHistory(transaction, from, "relationship_removed", context.actorUserId, descriptor, descriptor, now);
      await insertNeoCoreAuditLog(transaction, context.workspaceId, {
        actor: { actorType: "user", actorId: context.actorUserId }, action: NEO_GENERIC_RECORD_ACTIONS.relationshipRemoved,
        entityType: "neo_record_relationship", entityId: previous.id, before: { fromRecordId, fieldKey, toRecordId }, after: null,
      });
      return mapRelationshipRow(previous);
    });
  } catch (error) {
    if (isUniqueViolation(error) || isRetryConflict(error)) throw new NeoGenericRecordError("conflict", "Concurrent modification conflict; retry the operation.");
    throw error;
  }
}

export async function listRelatedRecords(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; recordId: string; fieldKey: string;
  direction?: "outgoing" | "incoming"; limit?: number; includeArchived?: boolean;
}): Promise<NeoGenericRecord[]> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "recordId", "fieldKey", "direction", "limit", "includeArchived"]), "Relationship traversal");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.read");
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const recordId = requiredText(input.recordId, "Record id", 200);
  const fieldKey = requiredKey(input.fieldKey, "Relationship field key");
  const direction = input.direction === undefined ? "outgoing" : enumValue(input.direction, "Relationship direction", ["outgoing", "incoming"] as const);
  const limit = input.limit === undefined ? 50 : integerValue(input.limit, "Relationship limit", 1, 100);
  const record = mapRecordRow(await loadRecordRow(db, context.workspaceId, recordId));
  if (record.instanceId !== instanceId) throw new NeoGenericRecordError("not_found", "Record not found in programme instance.");
  // Filter archived targets in SQL (a JOIN to neo_records) before LIMIT, so a page of edges that
  // point at archived records cannot crowd out non-archived targets beyond the limit. Default views
  // exclude archived related records, matching query/export semantics; includeArchived opts in.
  const targetFilter = input.includeArchived === true ? "" : " AND target.archived_at IS NULL";
  const rows = direction === "outgoing"
    ? await db.query<RelationshipRow>(
        `SELECT r.* FROM neo_record_relationships r
         JOIN neo_records target ON target.workspace_id = r.workspace_id AND target.instance_id = r.instance_id AND target.id = r.to_record_id
         WHERE r.workspace_id = $1 AND r.instance_id = $2 AND r.from_record_id = $3 AND r.field_key = $4${targetFilter}
         ORDER BY r.created_at ASC, r.id ASC LIMIT $5`,
        [context.workspaceId, instanceId, recordId, fieldKey, limit],
      )
    : await db.query<RelationshipRow>(
        `SELECT r.* FROM neo_record_relationships r
         JOIN neo_records target ON target.workspace_id = r.workspace_id AND target.instance_id = r.instance_id AND target.id = r.from_record_id
         WHERE r.workspace_id = $1 AND r.instance_id = $2 AND r.to_record_id = $3 AND r.field_key = $4${targetFilter}
         ORDER BY r.created_at ASC, r.id ASC LIMIT $5`,
        [context.workspaceId, instanceId, recordId, fieldKey, limit],
      );
  const result: NeoGenericRecord[] = [];
  for (const relationship of rows) {
    const relatedId = direction === "outgoing" ? relationship.to_record_id : relationship.from_record_id;
    // The JOIN above already filtered archived targets (unless includeArchived), so the target is
    // fetched by identity only.
    const related = await db.queryOne<RecordRow>(
      "SELECT * FROM neo_records WHERE workspace_id = $1 AND instance_id = $2 AND id = $3",
      [context.workspaceId, instanceId, relatedId],
    );
    if (related) result.push(mapRecordRow(related));
  }
  return result;
}

export async function previewRecordCsvImport(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; recordType: string; idempotencyKey: string;
  csv: string; duplicateFields?: string[]; now?: string;
}): Promise<NeoCsvImportPreview> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "recordType", "idempotencyKey", "csv", "duplicateFields", "now"]), "Record import preview");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const recordType = requiredKey(input.recordType, "Record type");
  const idempotencyKey = requiredText(input.idempotencyKey, "Import idempotency key", 200);
  if (typeof input.csv !== "string" || Buffer.byteLength(input.csv, "utf8") > MAX_IMPORT_BYTES) throw new NeoGenericRecordError("import_invalid", "CSV input is missing or too large.");
  const now = validateNow(input.now);
  const digest = digestCsv(input.csv);
  const id = randomUUID();
  try {
    return await db.transaction(async (transaction) => {
      const instance = await lockInstance(transaction, context.workspaceId, instanceId);
      if (instance.status === "archived") throw new NeoGenericRecordError("conflict", "Programme instance is archived.");
      const definition = await loadDefinition(transaction, context.workspaceId, instance.version_id);
      assertNoRequiredReferenceFields(definition, recordType);
      const duplicateFields = validateDuplicateFields(definition, recordType, input.duplicateFields);
      const existing = await transaction.queryOne<ImportRow>("SELECT * FROM neo_record_imports WHERE workspace_id = $1 AND idempotency_key = $2", [context.workspaceId, idempotencyKey]);
      if (existing) {
        if (existing.source_digest_sha256 !== digest || existing.instance_id !== instanceId || existing.record_type !== recordType) {
          throw new NeoGenericRecordError("conflict", "Import idempotency key is already used by a different preview or committed import.");
        }
        const storedPreview = parseJsonObject(existing.preview_json);
        if (!sameStringArray(duplicateFields, normalizeDuplicateFields(storedPreview.duplicateFields))) {
          throw new NeoGenericRecordError("conflict", "Import idempotency key is already used by a different preview or committed import.");
        }
        // Replay recomputes diagnostics so the canCommit flag stays internally consistent.
        const validation = await validateCsvRows(transaction, context.workspaceId, instanceId, definition, recordType, input.csv, duplicateFields);
        return { importId: existing.id, status: "preview", digestSha256: digest, ...validation, canCommit: validation.errors.length === 0 && validation.duplicateRows.length === 0 };
      }
      const validation = await validateCsvRows(transaction, context.workspaceId, instanceId, definition, recordType, input.csv, duplicateFields);
      const canCommit = validation.errors.length === 0 && validation.duplicateRows.length === 0;
      const previewJson = JSON.stringify({ rowCount: validation.rowCount, validRowCount: validation.validRowCount, errors: validation.errors, duplicateRows: validation.duplicateRows, canCommit, duplicateFields });
      await transaction.execute(
        `INSERT INTO neo_record_imports (
          id, workspace_id, instance_id, record_type, idempotency_key, source_digest_sha256, status, preview_json, result_json, created_by_user_id, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'preview', $7, NULL, $8, $9, $9)`,
        [id, context.workspaceId, instanceId, recordType, idempotencyKey, digest, previewJson, context.actorUserId, now],
      );
      return { importId: id, status: "preview", digestSha256: digest, ...validation, canCommit };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new NeoGenericRecordError("conflict", "Import idempotency key is already used.");
    if (isRetryConflict(error)) throw new NeoGenericRecordError("conflict", "Concurrent modification conflict; retry the operation.");
    throw error;
  }
}

export async function commitRecordCsvImport(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; recordType: string; idempotencyKey: string;
  csv: string; duplicateFields?: string[]; now?: string;
}): Promise<NeoCsvImportResult> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "recordType", "idempotencyKey", "csv", "duplicateFields", "now"]), "Record import commit");
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const recordType = requiredKey(input.recordType, "Record type");
  const idempotencyKey = requiredText(input.idempotencyKey, "Import idempotency key", 200);
  if (typeof input.csv !== "string" || Buffer.byteLength(input.csv, "utf8") > MAX_IMPORT_BYTES) throw new NeoGenericRecordError("import_invalid", "CSV input is missing or too large.");
  const now = validateNow(input.now);
  const digest = digestCsv(input.csv);
  try {
    return await db.transaction(async (transaction) => {
      const instance = await lockInstance(transaction, context.workspaceId, instanceId);
      if (instance.status === "archived") throw new NeoGenericRecordError("conflict", "Programme instance is archived.");
      const definition = await loadDefinition(transaction, context.workspaceId, instance.version_id);
      assertNoRequiredReferenceFields(definition, recordType);
      const duplicateFields = validateDuplicateFields(definition, recordType, input.duplicateFields);
      const existing = await transaction.queryOne<ImportRow>("SELECT * FROM neo_record_imports WHERE workspace_id = $1 AND idempotency_key = $2 FOR UPDATE", [context.workspaceId, idempotencyKey]);
      if (!existing) throw new NeoGenericRecordError("import_invalid", "Import preview is required before committing.");
      if (existing.instance_id !== instanceId || existing.record_type !== recordType || existing.source_digest_sha256 !== digest) throw new NeoGenericRecordError("import_invalid", "Import does not match the stored preview.");
      const storedPreview = parseJsonObject(existing.preview_json);
      if (!sameStringArray(duplicateFields, normalizeDuplicateFields(storedPreview.duplicateFields))) throw new NeoGenericRecordError("import_invalid", "Import duplicate fields do not match the stored preview.");
      if (existing.status === "committed") {
        const stored = parseJsonObject(existing.result_json ?? "{}");
        return { importId: existing.id, status: "committed", duplicate: true, recordIds: Array.isArray(stored.recordIds) ? stored.recordIds.map(String) : [], importedCount: Number(stored.importedCount ?? 0), digestSha256: digest };
      }
      // Serialize duplicate detection across concurrent writers of this instance/type so two
      // concurrent imports (or an import racing a create) cannot insert the same duplicate key.
      // The advisory lock is taken before the duplicate scan and held through the inserts.
      if (duplicateFields.length > 0) await lockDuplicateScope(transaction, context.workspaceId, instanceId, recordType);
      const validation = await validateCsvRows(transaction, context.workspaceId, instanceId, definition, recordType, input.csv, duplicateFields);
      if (validation.errors.length > 0 || validation.duplicateRows.length > 0) throw new NeoGenericRecordError("import_invalid", "Import contains validation errors or duplicate rows.");
      const parsed = parseCsv(input.csv);
      const headers = parsed.headers;
      const duplicateFieldsJson = duplicateFields.length > 0 ? JSON.stringify(duplicateFields) : null;
      const fieldMap = recordFieldMap(definition, recordType);
      const recordIds: string[] = [];
      for (const row of parsed.rows) {
        const data: Record<string, unknown> = {};
        headers.forEach((header, index) => {
          const raw = row[index] ?? "";
          if (raw !== "") data[header] = parseCellValue(raw, definition, recordType, header);
        });
        const normalized = validateRecordData(definition, recordType, data);
        const id = randomUUID();
        const duplicateKeyValue = duplicateFields.length > 0 ? duplicateKey(normalized, duplicateFields, fieldMap) : null;
        await transaction.execute(
          `INSERT INTO neo_records (id, workspace_id, instance_id, record_type, data_json, duplicate_fields_json, duplicate_key, archived_at, created_by_user_id, updated_by_user_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $8, $9, $9)`,
          [id, context.workspaceId, instanceId, recordType, JSON.stringify(normalized), duplicateFieldsJson, duplicateKeyValue, context.actorUserId, now],
        );
        const record = mapRecordRow(await loadRecordRow(transaction, context.workspaceId, id));
        await appendHistory(transaction, record, "imported", context.actorUserId, null, normalized, now);
        recordIds.push(id);
      }
      const result = { recordIds, importedCount: recordIds.length };
      await transaction.execute(
        "UPDATE neo_record_imports SET status = 'committed', result_json = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
        [JSON.stringify(result), now, context.workspaceId, existing.id],
      );
      await insertNeoCoreAuditLog(transaction, context.workspaceId, {
        actor: { actorType: "user", actorId: context.actorUserId }, action: NEO_GENERIC_RECORD_ACTIONS.importCommitted,
        entityType: "neo_record_import", entityId: existing.id, before: null,
        after: { instanceId, recordType, idempotencyKey, digestSha256: digest, importedCount: recordIds.length },
      });
      return { importId: existing.id, status: "committed", duplicate: false, recordIds, importedCount: recordIds.length, digestSha256: digest };
    });
  } catch (error) {
    if (isUniqueViolation(error) || isRetryConflict(error)) throw new NeoGenericRecordError("conflict", "Concurrent modification conflict; retry the operation.");
    throw error;
  }
}

export async function exportRecordsCsv(db: AppDatabase, input: {
  actorUserId: string; workspaceId: string; instanceId: string; recordType: string; includeArchived?: boolean; limit?: number;
}): Promise<{ csv: string; rowCount: number; truncated: boolean }> {
  assertKnownKeys(input, new Set(["actorUserId", "workspaceId", "instanceId", "recordType", "includeArchived", "limit"]), "Record export");
  // Export can exfiltrate a whole dataset, so it requires programme.manage (not just programme.read)
  // and writes an audit event (counts/record type only, never row data) in the same transaction.
  const context = await requireContext(db, input.actorUserId, input.workspaceId, "programme.manage");
  const instanceId = requiredText(input.instanceId, "Instance id", 200);
  const recordType = requiredKey(input.recordType, "Record type");
  return await db.transaction(async (transaction) => {
    const instance = await loadInstanceRow(transaction, context.workspaceId, instanceId);
    const definition = await loadDefinition(transaction, context.workspaceId, instance.version_id);
    const record = definition.records.find((candidate) => candidate.key === recordType);
    if (!record) throw new NeoGenericRecordError("validation_failed", `Unknown record type: ${recordType}.`);
    const fieldMap = new Map(record.fields.map((field) => [field.key, field]));
    const limit = input.limit === undefined ? MAX_EXPORT_ROWS : integerValue(input.limit, "Export limit", 1, MAX_EXPORT_ROWS);
    // Fetch one extra row to detect truncation instead of silently dropping rows past the cap.
    const rows = await transaction.query<RecordRow>(
      `SELECT * FROM neo_records WHERE workspace_id = $1 AND instance_id = $2 AND record_type = $3${input.includeArchived ? "" : " AND archived_at IS NULL"} ORDER BY created_at ASC, id ASC LIMIT $4`,
      [context.workspaceId, instanceId, recordType, limit + 1],
    );
    const truncated = rows.length > limit;
    const page = truncated ? rows.slice(0, limit) : rows;
    const headers = record.fields.filter((field) => field.type !== "reference").map((field) => field.key);
    const csvRows: string[][] = [headers];
    for (const row of page.map(mapRecordRow)) {
      csvRows.push(headers.map((header) => serializeCell(row.data[header], fieldMap.get(header)!)));
    }
    const csv = encodeCsv(csvRows);
    await insertNeoCoreAuditLog(transaction, context.workspaceId, {
      actor: { actorType: "user", actorId: context.actorUserId }, action: NEO_GENERIC_RECORD_ACTIONS.exported,
      entityType: "neo_record_instance", entityId: instanceId, before: null,
      after: { recordType, rowCount: page.length, truncated, includeArchived: input.includeArchived === true },
    });
    return { csv, rowCount: page.length, truncated };
  });
}

export function parseCsv(text: string): { headers: string[]; rows: string[][] } {
  if (typeof text !== "string") throw new NeoGenericRecordError("import_invalid", "CSV input must be text.");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const all: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let cellChars = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    cellChars += 1;
    if (cellChars > MAX_CSV_CELL_CHARS) throw new NeoGenericRecordError("import_invalid", "CSV cell is too long.");
    if (inQuotes) {
      if (char === "\"") {
        const next = text[index + 1];
        if (next === "\"") { cell += "\""; index += 1; }
        else {
          if (next !== undefined && next !== "," && next !== "\r" && next !== "\n") {
            throw new NeoGenericRecordError("import_invalid", "Unexpected text after closing CSV quote.");
          }
          inQuotes = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === "\"") {
      if (cell.length > 0) throw new NeoGenericRecordError("import_invalid", "CSV quote appeared inside an unquoted field.");
      inQuotes = true;
    } else if (char === ",") {
      row.push(cell); cell = ""; cellChars = 0;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      // Skip a blank line, but keep a quoted empty field as a single-column row.
      if (row.length > 0 || cellChars > 1) all.push([...row, cell]);
      cell = ""; cellChars = 0;
      row = [];
      if (all.length > MAX_IMPORT_ROWS + 1) throw new NeoGenericRecordError("import_invalid", "CSV has too many rows.");
    } else {
      cell += char;
    }
  }
  if (inQuotes) throw new NeoGenericRecordError("import_invalid", "CSV contains an unterminated quoted field.");
  if (cellChars > 0 || row.length > 0) all.push([...row, cell]);
  // The 2000 data-row cap is also enforced for a final row that ends at EOF without a trailing
  // newline (the in-loop check above only runs when a newline terminates a row).
  if (all.length > MAX_IMPORT_ROWS + 1) throw new NeoGenericRecordError("import_invalid", "CSV has too many rows.");
  if (all.length === 0) throw new NeoGenericRecordError("import_invalid", "CSV must include a header row.");
  const headers = all[0]!;
  if (headers.length === 0 || headers.some((header) => !header.trim())) throw new NeoGenericRecordError("import_invalid", "CSV header contains an empty column.");
  if (new Set(headers).size !== headers.length) throw new NeoGenericRecordError("import_invalid", "CSV header columns must be unique.");
  return { headers, rows: all.slice(1).map((cells) => {
    if (cells.length !== headers.length) throw new NeoGenericRecordError("import_invalid", "CSV row column count does not match the header.");
    return cells;
  }) };
}

export function encodeCsv(rows: string[][]): string {
  return rows.map((row) => row.length === 1 && row[0] === "" ? '""' : row.map(encodeCsvCell).join(",")).join("\r\n") + "\r\n";
}

// Low-level RFC4180-style cell encoder: quoting/escaping only. Spreadsheet formula neutralization is
// applied earlier, type-aware, by serializeCell so import can reverse it for the same field types.
function encodeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value) || /^\s|\s$/.test(value)) return `"${value.replace(/"/g, "\"\"")}"`;
  return value;
}

async function validateCsvRows(
  db: AppDatabase, workspaceId: string, instanceId: string, definition: NeoApplicationDefinition,
  recordType: string, csv: string, duplicateFieldsInput?: string[],
): Promise<{ rowCount: number; validRowCount: number; errors: Array<{ row: number; field?: string; message: string }>; duplicateRows: Array<{ row: number; duplicateOfRow?: number; reason: string }> }> {
  const parsed = parseCsv(csv);
  const record = definition.records.find((candidate) => candidate.key === recordType);
  if (!record) throw new NeoGenericRecordError("validation_failed", `Unknown record type: ${recordType}.`);
  const fieldMap = new Map(record.fields.map((field) => [field.key, field]));
  for (const header of parsed.headers) {
    const field = fieldMap.get(header);
    if (!field) throw new NeoGenericRecordError("import_invalid", `CSV column is not a field on ${recordType}: ${header}.`);
    if (field.type === "reference") throw new NeoGenericRecordError("import_invalid", `Reference field ${header} cannot be imported inline; relationships are explicit.`);
  }
  if (parsed.rows.length > MAX_IMPORT_ROWS) throw new NeoGenericRecordError("import_invalid", `CSV exceeds the maximum of ${MAX_IMPORT_ROWS} rows.`);
  const duplicateFields = validateDuplicateFields(definition, recordType, duplicateFieldsInput);
  const errors: Array<{ row: number; field?: string; message: string }> = [];
  const duplicateRows: Array<{ row: number; duplicateOfRow?: number; reason: string }> = [];
  const seenKeys = new Map<string, number>();
  let validRowCount = 0;
  for (const [rowIndex, cells] of parsed.rows.entries()) {
    const rowNumber = rowIndex + 2;
    const data: Record<string, unknown> = {};
    let rowHasError = false;
    for (const [columnIndex, header] of parsed.headers.entries()) {
      const raw = cells[columnIndex] ?? "";
      if (raw === "") continue;
      try {
        data[header] = parseCellValue(raw, definition, recordType, header);
      } catch (error) {
        errors.push({ row: rowNumber, field: header, message: error instanceof Error ? error.message : "Invalid cell." });
        rowHasError = true;
      }
    }
    if (rowHasError) continue;
    let normalized: Record<string, unknown>;
    try {
      normalized = validateRecordData(definition, recordType, data);
    } catch (error) {
      errors.push({ row: rowNumber, message: error instanceof Error ? error.message : "Invalid row." });
      continue;
    }
    let duplicate = false;
    if (duplicateFields.length > 0) {
      const key = duplicateKey(normalized, duplicateFields, fieldMap);
      if (seenKeys.has(key)) { duplicateRows.push({ row: rowNumber, duplicateOfRow: seenKeys.get(key), reason: "Duplicate key within import file." }); duplicate = true; }
      else seenKeys.set(key, rowNumber);
      if (!duplicate) {
        const existing = await findDuplicate(db, workspaceId, instanceId, recordType, normalized, duplicateFields, fieldMap);
        if (existing) { duplicateRows.push({ row: rowNumber, reason: "Duplicate exists in workspace records." }); duplicate = true; }
      }
    }
    if (!duplicate) validRowCount += 1;
  }
  return { rowCount: parsed.rows.length, validRowCount, errors, duplicateRows };
}

function parseCellValue(raw: string, definition: NeoApplicationDefinition, recordType: string, header: string): unknown {
  const record = definition.records.find((candidate) => candidate.key === recordType)!;
  const field = record.fields.find((candidate) => candidate.key === header)!;
  // Reverse the exporter's formula neutralization for the same field types that received it
  // (text-like fields and phone). number/boolean/multi_select/file_upload never receive the prefix.
  const value = TEXT_LIKE_FIELD_TYPES.has(field.type) || field.type === "phone" ? unescapeFormulaCell(raw) : raw;
  if (field.type === "number") {
    const number = Number(value);
    if (!value.trim() || !Number.isFinite(number)) throw new NeoGenericRecordError("validation_failed", "Cell must be a number.");
    return number;
  }
  if (field.type === "boolean") {
    if (value === "true") return true;
    if (value === "false") return false;
    throw new NeoGenericRecordError("validation_failed", "Cell must be true or false.");
  }
  if (field.type === "multi_select" || field.type === "file_upload") {
    try { return JSON.parse(value); } catch { throw new NeoGenericRecordError("validation_failed", "Cell must be valid JSON."); }
  }
  return value;
}

const TEXT_LIKE_FIELD_TYPES: ReadonlySet<NeoFieldType> = new Set(["text", "long_text", "identifier", "email", "select", "date"]);

function serializeCell(value: unknown, field: NeoFieldDefinition): string {
  if (value === undefined || value === null) return "";
  let cell: string;
  if (typeof value === "string") cell = value;
  else if (typeof value === "number" || typeof value === "boolean") cell = String(value);
  else cell = JSON.stringify(value);
  return neutralizeFormulaCell(cell, field.type, value);
}

// Bijective spreadsheet formula-injection neutralization. A single predicate drives both halves so
// export and import are exact inverses for the affected field types:
//   needsFormulaEscape(v) = v starts with `'` OR v with all leading Unicode whitespace (space, NBSP,
//                           tab, CR, LF and other `\s` whitespace) removed starts with `=`, `+`, `-`, `@`.
//   export: needsFormulaEscape(v) ? `'` + v : v.
//   import: v starts with `'` AND needsFormulaEscape(v.slice(1)) ? v.slice(1) : v.
// A leading `+` is preserved only for valid E.164 phone numbers and a leading `-` only for number
// fields, so legitimate phones and negative numbers still round-trip.
function needsFormulaEscape(value: string): boolean {
  if (value.startsWith("'")) return true;
  return /^[=+\-@]/.test(value.replace(/^\s+/u, ""));
}

function escapeFormulaCell(value: string): string {
  return needsFormulaEscape(value) ? `'${value}` : value;
}

function unescapeFormulaCell(value: string): string {
  return value.startsWith("'") && needsFormulaEscape(value.slice(1)) ? value.slice(1) : value;
}

// Type-aware scope for the neutralization helper pair: text-like fields always; phone only when not
// valid E.164 (a valid E.164 keeps its leading `+`); number only when not a valid finite number
// (a valid number keeps its leading `-`).
function neutralizeFormulaCell(cell: string, type: NeoFieldType, value: unknown): string {
  if (type === "phone") return isE164Phone(cell) ? cell : escapeFormulaCell(cell);
  if (type === "number") return isValidNumber(value) ? cell : escapeFormulaCell(cell);
  if (!TEXT_LIKE_FIELD_TYPES.has(type)) return cell;
  return escapeFormulaCell(cell);
}

function isE164Phone(value: string): boolean {
  return /^\+[1-9][0-9]{1,14}$/.test(value);
}

function isValidNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value);
}

// The relationship descriptor recorded in history rows for relationship_added/relationship_removed
// so listRecordHistory shows which relationship (fieldKey, toRecordId) changed on the record.
function relationshipDescriptor(fieldKey: string, toRecordId: string): Record<string, unknown> {
  return { fieldKey, toRecordId };
}

type InitialLink = { fieldKey: string; toRecordIds: string[] };

// Validates the optional `links` input on create: an object mapping reference field keys to a
// non-empty list of record ids (deduplicated, sorted, each bounded).
function validateInitialLinks(definition: NeoApplicationDefinition, recordType: string, linksInput: unknown): InitialLink[] {
  if (linksInput === undefined) return [];
  if (typeof linksInput !== "object" || linksInput === null || Array.isArray(linksInput)) {
    throw new NeoGenericRecordError("invalid_input", "Links must be an object mapping field keys to record ids.");
  }
  const record = definition.records.find((candidate) => candidate.key === recordType);
  if (!record) throw new NeoGenericRecordError("validation_failed", `Unknown record type: ${recordType}.`);
  const fieldMap = new Map(record.fields.map((field) => [field.key, field]));
  const links: InitialLink[] = [];
  for (const key of Object.keys(linksInput)) {
    const field = fieldMap.get(key);
    if (!field || field.type !== "reference") throw new NeoGenericRecordError("relationship_invalid", `Field ${key} is not a reference field on the record.`);
    const value = (linksInput as Record<string, unknown>)[key];
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_INITIAL_LINK_TARGETS) {
      throw new NeoGenericRecordError("invalid_input", `Initial links for ${key} must be a list of 1-${MAX_INITIAL_LINK_TARGETS} record ids.`);
    }
    const toRecordIds = [...new Set(value.map((id) => requiredText(id, "Link target record id", 200)))].sort();
    links.push({ fieldKey: key, toRecordIds });
  }
  return links;
}

function assertRequiredReferencesSatisfied(definition: NeoApplicationDefinition, recordType: string, initialLinks: InitialLink[]): void {
  const record = definition.records.find((candidate) => candidate.key === recordType);
  if (!record) throw new NeoGenericRecordError("validation_failed", `Unknown record type: ${recordType}.`);
  const provided = new Set(initialLinks.map((link) => link.fieldKey));
  for (const field of record.fields) {
    if (field.type === "reference" && field.required && !provided.has(field.key)) {
      throw new NeoGenericRecordError("validation_failed", `Field ${field.key} is required; provide at least one initial link.`);
    }
  }
}

// Creates the initial relationship edges for a new record in the same transaction, with the same
// definition/instance/archived validation, target-type check, locking, history and audit as
// linkRecordRelationships. The owning instance row is already locked by the caller.
async function insertInitialLinks(
  db: AppDatabase,
  context: { workspaceId: string; actorUserId: string },
  instanceId: string,
  definition: NeoApplicationDefinition,
  from: NeoGenericRecord,
  initialLinks: InitialLink[],
  now: string,
): Promise<void> {
  if (initialLinks.length === 0) return;
  // Global lock order: instance row is already locked; lock every target record sorted by id.
  const allTargetIds = [...new Set(initialLinks.flatMap((link) => link.toRecordIds))].sort();
  const targetRows = await lockRecordRowsSorted(db, context.workspaceId, allTargetIds);
  const recordDef = definition.records.find((candidate) => candidate.key === from.recordType)!;
  const fieldMap = new Map(recordDef.fields.map((field) => [field.key, field]));
  for (const link of initialLinks) {
    const field = fieldMap.get(link.fieldKey)!;
    for (const toRecordId of link.toRecordIds) {
      const to = mapRecordRow(targetRows.get(toRecordId)!);
      if (to.instanceId !== instanceId) throw new NeoGenericRecordError("not_found", "Record not found in programme instance.");
      if (to.archivedAt) throw new NeoGenericRecordError("conflict", "Archived records are immutable except explicit restore.");
      if (field.referenceRecord !== to.recordType) throw new NeoGenericRecordError("relationship_invalid", "Relationship target record type does not match the field definition.");
      await writeRelationshipEdge(db, context.workspaceId, context.actorUserId, instanceId, from, link.fieldKey, toRecordId, now);
    }
  }
}

// Inserts one relationship edge (idempotently) plus its history revision and audit event. Callers
// must have already validated the reference field/target type and locked the instance + records.
async function writeRelationshipEdge(
  db: AppDatabase,
  workspaceId: string,
  actorUserId: string,
  instanceId: string,
  from: NeoGenericRecord,
  fieldKey: string,
  toRecordId: string,
  now: string,
): Promise<NeoRecordRelationship> {
  const existing = await db.queryOne<RelationshipRow>(
    "SELECT * FROM neo_record_relationships WHERE workspace_id = $1 AND instance_id = $2 AND from_record_id = $3 AND field_key = $4 AND to_record_id = $5",
    [workspaceId, instanceId, from.id, fieldKey, toRecordId],
  );
  if (existing) return mapRelationshipRow(existing);
  const id = randomUUID();
  await db.execute(
    "INSERT INTO neo_record_relationships (id, workspace_id, instance_id, from_record_id, field_key, to_record_id, created_by_user_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    [id, workspaceId, instanceId, from.id, fieldKey, toRecordId, actorUserId, now],
  );
  const relationship = mapRelationshipRow(await loadRelationshipRow(db, workspaceId, id));
  await appendHistory(db, from, "relationship_added", actorUserId, null, relationshipDescriptor(fieldKey, toRecordId), now);
  await insertNeoCoreAuditLog(db, workspaceId, {
    actor: { actorType: "user", actorId: actorUserId }, action: NEO_GENERIC_RECORD_ACTIONS.relationshipAdded,
    entityType: "neo_record_relationship", entityId: id, before: null, after: { fromRecordId: from.id, fieldKey, toRecordId },
  });
  return relationship;
}

// CSV import cannot create relationship edges, so a record type that has a required reference
// field is rejected up front (documented as not yet supported) instead of importing rows that can
// never satisfy the required reference.
function assertNoRequiredReferenceFields(definition: NeoApplicationDefinition, recordType: string): void {
  const record = definition.records.find((candidate) => candidate.key === recordType);
  if (!record) throw new NeoGenericRecordError("validation_failed", `Unknown record type: ${recordType}.`);
  const requiredReference = record.fields.find((field) => field.type === "reference" && field.required);
  if (requiredReference) throw new NeoGenericRecordError("import_invalid", `CSV import is not supported for record type ${recordType} because reference field ${requiredReference.key} is required.`);
}

// Restoring an archived record re-activates its duplicate key; pre-check under the duplicate scope
// so a collision surfaces as a non-retryable `duplicate` rather than a raw 23505 mapped to `conflict`.
async function assertRestoreNotDuplicate(db: AppDatabase, workspaceId: string, row: RecordRow, recordId: string): Promise<void> {
  if (row.duplicate_key === null) return;
  await lockDuplicateScope(db, workspaceId, row.instance_id, row.record_type);
  const colliding = await db.queryOne<RecordRow>(
    "SELECT * FROM neo_records WHERE workspace_id = $1 AND instance_id = $2 AND record_type = $3 AND duplicate_fields_json = $4 AND duplicate_key = $5 AND archived_at IS NULL AND id <> $6 LIMIT 1",
    [workspaceId, row.instance_id, row.record_type, row.duplicate_fields_json, row.duplicate_key, recordId],
  );
  if (colliding) throw new NeoGenericRecordError("duplicate", "Restoring this record would collide with an active duplicate key.");
}

async function appendHistory(db: AppDatabase, record: NeoGenericRecord, action: string, actorUserId: string, before: Record<string, unknown> | null, after: Record<string, unknown>, now: string): Promise<void> {
  const next = await db.queryOne<{ max: number | null }>("SELECT MAX(revision) AS max FROM neo_record_history WHERE workspace_id = $1 AND record_id = $2", [record.workspaceId, record.id]);
  const revision = (next?.max ?? 0) + 1;
  await db.execute(
    `INSERT INTO neo_record_history (id, workspace_id, instance_id, record_id, revision, action, actor_user_id, before_json, after_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [randomUUID(), record.workspaceId, record.instanceId, record.id, revision, action, actorUserId, before ? JSON.stringify(before) : null, JSON.stringify(after), now],
  );
}

async function auditRecord(db: AppDatabase, actorUserId: string, workspaceId: string, action: string, record: NeoGenericRecord): Promise<void> {
  await insertNeoCoreAuditLog(db, workspaceId, {
    actor: { actorType: "user", actorId: actorUserId }, action,
    entityType: "neo_record", entityId: record.id, before: null,
    after: { instanceId: record.instanceId, recordType: record.recordType, archivedAt: record.archivedAt ?? null },
  });
}

async function lockInstance(db: AppDatabase, workspaceId: string, instanceId: string): Promise<InstanceRow> {
  const row = await db.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspaceId, instanceId]);
  if (!row) throw new NeoGenericRecordError("not_found", "Programme instance not found.");
  return row;
}
async function loadInstanceRow(db: AppDatabase, workspaceId: string, instanceId: string): Promise<InstanceRow> {
  const row = await db.queryOne<InstanceRow>("SELECT * FROM neo_programme_instances WHERE workspace_id = $1 AND id = $2", [workspaceId, instanceId]);
  if (!row) throw new NeoGenericRecordError("not_found", "Programme instance not found.");
  return row;
}
// Loads a version definition under the caller's already-resolved operation context: workspace-scoped
// and integrity-verified, but without re-checking `workspace.read` (which replayNeoApplicationDefinitionVersion
// would do), so a role holding only the operation's own permission is never denied as an integrity error.
async function loadDefinition(db: AppDatabase, workspaceId: string, versionId: string): Promise<NeoApplicationDefinition> {
  try {
    const replay = await loadNeoApplicationDefinitionVersion(db, { workspaceId, versionId });
    return replay.compiled.definition;
  } catch (error) {
    if (error instanceof NeoApplicationLifecycleError) throw new NeoGenericRecordError(error.code === "not_found" ? "not_found" : "integrity_error", error.message);
    throw error;
  }
}
async function loadRecordRow(db: AppDatabase, workspaceId: string, recordId: string): Promise<RecordRow> {
  const row = await db.queryOne<RecordRow>("SELECT * FROM neo_records WHERE workspace_id = $1 AND id = $2", [workspaceId, recordId]);
  if (!row) throw new NeoGenericRecordError("not_found", "Record not found.");
  return row;
}
async function loadRecordRowForUpdate(db: AppDatabase, workspaceId: string, recordId: string): Promise<RecordRow> {
  const row = await db.queryOne<RecordRow>("SELECT * FROM neo_records WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspaceId, recordId]);
  if (!row) throw new NeoGenericRecordError("not_found", "Record not found.");
  return row;
}
// Reads every record's owning instance without taking a lock and rejects a batch that spans more
// than one programme instance, so bulk actions take exactly one instance lock.
async function resolveSingleInstance(db: AppDatabase, workspaceId: string, recordIds: string[]): Promise<string> {
  let instanceId: string | undefined;
  for (const recordId of recordIds) {
    const probe = await loadRecordRow(db, workspaceId, recordId);
    if (instanceId === undefined) instanceId = probe.instance_id;
    else if (probe.instance_id !== instanceId) throw new NeoGenericRecordError("invalid_input", "Bulk record actions must target records within a single programme instance.");
  }
  return instanceId!;
}
// Locks multiple record rows in one globally consistent order (ascending id) after the owning
// instance row is already locked, so no two operations can acquire record locks in opposite order.
async function lockRecordRowsSorted(db: AppDatabase, workspaceId: string, recordIds: string[]): Promise<Map<string, RecordRow>> {
  const sorted = [...recordIds].sort();
  const rows = new Map<string, RecordRow>();
  for (const id of sorted) {
    if (!rows.has(id)) rows.set(id, await loadRecordRowForUpdate(db, workspaceId, id));
  }
  return rows;
}
async function loadRelationshipRow(db: AppDatabase, workspaceId: string, relationshipId: string): Promise<RelationshipRow> {
  const row = await db.queryOne<RelationshipRow>("SELECT * FROM neo_record_relationships WHERE workspace_id = $1 AND id = $2", [workspaceId, relationshipId]);
  if (!row) throw new NeoGenericRecordError("not_found", "Relationship not found.");
  return row;
}

function mapRecordRow(row: RecordRow): NeoGenericRecord {
  return {
    id: row.id, workspaceId: row.workspace_id, instanceId: row.instance_id, recordType: row.record_type,
    data: parseJsonObject(row.data_json), ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
    createdByUserId: row.created_by_user_id, updatedByUserId: row.updated_by_user_id,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function mapHistoryRow(row: HistoryRow): NeoRecordHistoryEntry {
  return {
    id: row.id, workspaceId: row.workspace_id, instanceId: row.instance_id, recordId: row.record_id, revision: row.revision,
    action: row.action, actorUserId: row.actor_user_id,
    ...(row.before_json ? { before: parseJsonObject(row.before_json) } : {}), after: parseJsonObject(row.after_json), createdAt: row.created_at,
  };
}
function mapRelationshipRow(row: RelationshipRow): NeoRecordRelationship {
  return { id: row.id, workspaceId: row.workspace_id, instanceId: row.instance_id, fromRecordId: row.from_record_id, fieldKey: row.field_key, toRecordId: row.to_record_id, createdByUserId: row.created_by_user_id, createdAt: row.created_at };
}
function parseJsonObject(json: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function validateDuplicateFields(definition: NeoApplicationDefinition, recordType: string, input: string[] | undefined): string[] {
  if (input === undefined) return [];
  const record = definition.records.find((candidate) => candidate.key === recordType);
  if (!record) throw new NeoGenericRecordError("validation_failed", `Unknown record type: ${recordType}.`);
  if (!Array.isArray(input) || input.length > 10) throw new NeoGenericRecordError("invalid_input", "Duplicate fields must be a bounded array.");
  const keys = [...new Set(input.map((field) => requiredKey(field, "Duplicate field")))].sort();
  for (const key of keys) {
    const field = record.fields.find((candidate) => candidate.key === key);
    if (!field) throw new NeoGenericRecordError("validation_failed", `Duplicate field does not exist: ${key}.`);
    if (field.type === "reference" || field.type === "file_upload" || field.type === "multi_select") throw new NeoGenericRecordError("validation_failed", `Duplicate detection is not supported for field type ${field.type}.`);
  }
  return keys;
}
function recordFieldMap(definition: NeoApplicationDefinition, recordType: string): Map<string, NeoFieldDefinition> {
  const record = definition.records.find((candidate) => candidate.key === recordType)!;
  return new Map(record.fields.map((field) => [field.key, field]));
}

// Normalizes a value for duplicate detection so equivalent values collide deterministically:
//   - absent / null / empty string are identical (null);
//   - text/long_text/identifier/email: trim + Unicode NFC + case-fold (lowercase);
//   - phone: trim + Unicode NFC, then canonical E.164 digits (leading `+`, spaces/NBSP/hyphens removed);
//   - select/date: trim + Unicode NFC (exact option/date identity, no case-folding);
//   - number/boolean/multi_select: returned unchanged.
function normalizeDuplicateValue(field: NeoFieldDefinition | undefined, value: unknown): unknown {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return value; // number, boolean, multi_select (array)
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const nfc = trimmed.normalize("NFC");
  switch (field?.type) {
    case "email":
    case "identifier":
    case "text":
    case "long_text":
      return nfc.toLowerCase();
    case "phone":
      return canonicalPhone(nfc);
    default:
      return nfc; // select, date
  }
}

function canonicalPhone(value: string): string {
  // Canonical E.164 digit form: strip a leading `+`, then spaces/NBSP/hyphens, so `+2348012345678`
  // and `2348012345678` normalize to the same duplicate key (`2348012345678`).
  return value.replace(/^\+/, "").replace(/[\s-]/g, "");
}

function duplicateKey(data: Record<string, unknown>, fields: string[], fieldMap: Map<string, NeoFieldDefinition>): string {
  return createHash("sha256").update(JSON.stringify(fields.map((field) => normalizeDuplicateValue(fieldMap.get(field), data[field])))).digest("hex");
}
async function lockDuplicateScope(db: AppDatabase, workspaceId: string, instanceId: string, recordType: string): Promise<void> {
  await db.queryOne("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`neo-record-dup:${workspaceId}:${instanceId}:${recordType}`]);
}
async function assertNotDuplicate(db: AppDatabase, workspaceId: string, instanceId: string, recordType: string, data: Record<string, unknown>, fields: string[], fieldMap: Map<string, NeoFieldDefinition>): Promise<void> {
  if (await findDuplicate(db, workspaceId, instanceId, recordType, data, fields, fieldMap)) throw new NeoGenericRecordError("duplicate", "A record with the same duplicate key already exists.");
}
async function findDuplicate(db: AppDatabase, workspaceId: string, instanceId: string, recordType: string, data: Record<string, unknown>, fields: string[], fieldMap: Map<string, NeoFieldDefinition>): Promise<RecordRow | undefined> {
  // Complete and index-backed: match the exact normalized rule and its hashed key instead of
  // scanning an unordered 5001-row window that silently missed duplicates beyond it.
  return await db.queryOne<RecordRow>(
    "SELECT * FROM neo_records WHERE workspace_id = $1 AND instance_id = $2 AND record_type = $3 AND duplicate_fields_json = $4 AND duplicate_key = $5 AND archived_at IS NULL LIMIT 1",
    [workspaceId, instanceId, recordType, JSON.stringify(fields), duplicateKey(data, fields, fieldMap)],
  ) ?? undefined;
}
function parseDuplicateFields(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
function normalizeDuplicateFields(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}
function sameStringArray(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function validateFilters(input: unknown, fieldMap: Map<string, NeoFieldDefinition>): NeoRecordFilter[] {
  if (!Array.isArray(input) || input.length > 20) throw new NeoGenericRecordError("invalid_input", "Record filters must be a bounded array.");
  return input.map((raw) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new NeoGenericRecordError("invalid_input", "Filter must be an object.");
    assertKnownKeys(raw as object, new Set(["field", "op", "value"]), "Record filter");
    const filter = raw as Record<string, unknown>;
    const field = requiredKey(filter.field, "Filter field");
    if (!fieldMap.has(field)) throw new NeoGenericRecordError("validation_failed", `Filter field does not exist: ${field}.`);
    const op = enumValue(filter.op, "Filter operator", FILTER_OPS);
    if (filter.value === undefined) throw new NeoGenericRecordError("invalid_input", "Filter value is required.");
    if (op === "in" && (!Array.isArray(filter.value) || filter.value.length === 0 || filter.value.length > 100)) throw new NeoGenericRecordError("invalid_input", "The in filter requires 1-100 values.");
    if (op === "contains" && typeof filter.value !== "string") throw new NeoGenericRecordError("invalid_input", "The contains filter requires a string.");
    if ((op === "gte" || op === "lte") && typeof filter.value !== "number") throw new NeoGenericRecordError("invalid_input", "Range filters require a number.");
    return { field, op, value: filter.value };
  });
}
function validateSort(sort: NeoRecordQueryInput["sort"], fieldMap: Map<string, NeoFieldDefinition>): { field: string; direction: "asc" | "desc" } | undefined {
  if (sort === undefined) return undefined;
  if (typeof sort !== "object" || sort === null || Array.isArray(sort)) throw new NeoGenericRecordError("invalid_input", "Sort must be an object.");
  assertKnownKeys(sort as object, new Set(["field", "direction"]), "Record sort");
  const field = requiredKey(sort.field, "Sort field");
  if (!fieldMap.has(field) && !["created_at", "updated_at", "id"].includes(field)) throw new NeoGenericRecordError("validation_failed", `Sort field is not allowed: ${field}.`);
  const direction = sort.direction === undefined ? "asc" : enumValue(sort.direction, "Sort direction", ["asc", "desc"] as const);
  return { field, direction };
}
function sortValue(record: NeoGenericRecord, field: string): unknown {
  if (field === "created_at") return record.createdAt;
  if (field === "updated_at") return record.updatedAt;
  if (field === "id") return record.id;
  return record.data[field];
}

function matchesFilter(data: Record<string, unknown>, filter: NeoRecordFilter): boolean {
  const value = data[filter.field];
  if (filter.op === "eq") return value === filter.value;
  if (filter.op === "not_eq") return value !== filter.value;
  if (filter.op === "contains") return typeof value === "string" && value.toLowerCase().includes(String(filter.value).toLowerCase());
  if (filter.op === "in") return Array.isArray(filter.value) && filter.value.includes(value);
  if (filter.op === "gte") return typeof value === "number" && value >= (filter.value as number);
  return typeof value === "number" && value <= (filter.value as number);
}

function buildGroups(records: NeoGenericRecord[], field: string): Array<{ key: string; count: number }> {
  const map = new Map<string, number>();
  for (const record of records) {
    const value = record.data[field];
    const key = value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  if (map.size > 100) throw new NeoGenericRecordError("limit_exceeded", "Grouping produces too many groups.");
  return [...map.entries()].map(([key, count]) => ({ key, count })).sort((left, right) => left.key.localeCompare(right.key));
}

function compareValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (left === undefined || left === null) return -1;
  if (right === undefined || right === null) return 1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left).localeCompare(String(right));
}

function digestCsv(csv: string): string {
  return createHash("sha256").update(csv, "utf8").digest("hex");
}

function assertKnownKeys(input: object, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new NeoGenericRecordError("invalid_input", `${label} cannot set unknown field: ${key}.`);
}
function requiredText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new NeoGenericRecordError("invalid_input", `${label} is required.`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) throw new NeoGenericRecordError("invalid_input", `${label} must be 1-${maxLength} printable characters.`);
  return trimmed;
}
function requiredKey(value: unknown, label: string): string {
  const text = requiredText(value, label, 64);
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(text)) throw new NeoGenericRecordError("invalid_input", `${label} must be a lowercase key.`);
  return text;
}
function integerValue(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new NeoGenericRecordError("invalid_input", `${label} must be an integer.`);
  if (value < min || value > max) throw new NeoGenericRecordError("invalid_input", `${label} must be between ${min} and ${max}.`);
  return value;
}
function enumValue<T extends string>(value: unknown, label: string, values: readonly T[]): T {
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) throw new NeoGenericRecordError("invalid_input", `${label} is invalid.`);
  return value as T;
}
function validateNow(value: unknown): string {
  if (value === undefined) return new Date().toISOString();
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new NeoGenericRecordError("invalid_input", "Timestamp must be an ISO date string.");
  return new Date(value).toISOString();
}
function isUniqueViolation(error: unknown): boolean {
  const typed = error as { code?: string; message?: string };
  return typed?.code === "23505" || /unique constraint|unique violation/i.test(typed?.message ?? "");
}
function isRetryConflict(error: unknown): boolean {
  const typed = error as { code?: string; message?: string };
  return typed?.code === "40P01" || typed?.code === "40001" || /deadlock detected|could not serialize access/i.test(typed?.message ?? "");
}
