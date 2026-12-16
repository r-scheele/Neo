import type { AppDatabase } from "../shared/db";
import {
  compileNeoApplicationDefinition,
  compileNeoApplicationDraft,
  type NeoFieldCondition,
  type NeoFieldDefinition,
} from "./application-definition";
import {
  analyzeNeoApplicationDefinitionCompatibility, previewNeoApplicationDefinition, updateNeoApplicationDraft,
} from "./application-lifecycle";
import { projectNeoForm } from "./form-validation";
import { resolveNeoCoreTenantContext } from "./tenant-isolation";

export class NeoFormEditError extends Error {
  constructor(public readonly code: "invalid_edit" | "stale_draft" | "shared_field", message: string) {
    super(message);
    this.name = "NeoFormEditError";
  }
}

const KEY = /^[a-z][a-z0-9_-]{0,63}$/;

export function previewNeoFormEdit(input: {
  definition: unknown;
  expectedDigest: string;
  formKey: string;
  operations: unknown;
}) {
  const original = compileNeoApplicationDefinition(input.definition);
  if (input.expectedDigest !== original.digestSha256) {
    throw new NeoFormEditError("stale_draft", "The form draft changed. Review its current version before making edits.");
  }
  if (!Array.isArray(input.operations) || input.operations.length === 0 || input.operations.length > 20) {
    throw new NeoFormEditError("invalid_edit", "Supply between one and twenty form edits.");
  }
  const definition = original.definition;
  const candidate = structuredClone(definition);
  const form = candidate.forms.find((form) => form.key === key(input.formKey));
  const record = candidate.records.find((record) => record.key === form?.recordKey);
  if (!form || !record) throw new NeoFormEditError("invalid_edit", "The selected form is unavailable.");

  for (const value of input.operations) {
    const edit = object(value);
    switch (edit.kind) {
      case "add_field": {
        allowOnly(edit, ["kind", "sectionKey", "field"]);
        const section = form.sections.find((section) => section.key === key(edit.sectionKey));
        const field = object(edit.field);
        const fieldKey = key(field.key);
        if (!section || record.fields.some((field) => field.key === fieldKey)) {
          throw new NeoFormEditError("invalid_edit", "Choose an existing section and a new question key.");
        }
        record.fields.push(field as NeoFieldDefinition);
        section.fields.push(fieldKey);
        break;
      }
      case "remove_field": {
        allowOnly(edit, ["kind", "sectionKey", "fieldKey"]);
        const section = form.sections.find((section) => section.key === key(edit.sectionKey));
        const fieldKey = key(edit.fieldKey);
        if (!section?.fields.includes(fieldKey)) {
          throw new NeoFormEditError("invalid_edit", "That question is absent from the selected section.");
        }
        section.fields = section.fields.filter((existing) => existing !== fieldKey);
        break;
      }
      case "set_required":
      case "set_visibility": {
        const fieldKey = key(edit.fieldKey);
        const field = record.fields.find((field) => field.key === fieldKey);
        if (!field || !form.sections.some((section) => section.fields.includes(fieldKey))) {
          throw new NeoFormEditError("invalid_edit", "That question is absent from the selected form.");
        }
        const shared = candidate.forms.some((other) => other !== form && other.recordKey === record.key
          && other.sections.some((section) => section.fields.includes(fieldKey)));
        if (shared) throw new NeoFormEditError("shared_field", "This question is shared with another form. Select a form-specific question.");
        if (edit.kind === "set_required") {
          allowOnly(edit, ["kind", "fieldKey", "required"]);
          if (typeof edit.required !== "boolean") throw new NeoFormEditError("invalid_edit", "Supply a boolean required value.");
          field.required = edit.required;
        } else {
          allowOnly(edit, ["kind", "fieldKey", "condition"]);
          if (edit.condition === null) delete field.visibleWhen;
          else field.visibleWhen = object(edit.condition) as NeoFieldCondition;
        }
        break;
      }
      case "set_deadline":
        allowOnly(edit, ["kind", "closesAt"]);
        if (edit.closesAt === null) delete candidate.capacity.registrationClosesAt;
        else if (typeof edit.closesAt === "string") candidate.capacity.registrationClosesAt = edit.closesAt;
        else throw new NeoFormEditError("invalid_edit", "Supply a UTC deadline or clear the existing deadline.");
        break;
      case "set_capacity":
        allowOnly(edit, ["kind", "maxApplications"]);
        if (typeof edit.maxApplications !== "number") throw new NeoFormEditError("invalid_edit", "Supply a numeric application capacity.");
        candidate.capacity.maxRecords = edit.maxApplications;
        break;
      default:
        throw new NeoFormEditError("invalid_edit", "Unknown form edit.");
    }
  }

  const compiled = compileNeoApplicationDraft(candidate);
  projectNeoForm(compiled.definition, form.key);
  const compatibility = analyzeNeoApplicationDefinitionCompatibility(definition, compiled.definition);
  return {
    formKey: form.key,
    baseDigest: original.digestSha256,
    definition: compiled.definition,
    digest: compiled.digestSha256,
    compatibility,
  };
}

type StoredFormEdit = {
  workspaceId: string;
  definitionId: string;
  formKey: string;
  expectedDigest: string;
  operations: unknown;
};

export async function previewStoredNeoFormEdit(db: AppDatabase, actorUserId: string, input: StoredFormEdit) {
  const draft = await previewNeoApplicationDefinition(db, {
    actorUserId, workspaceId: input.workspaceId, definitionId: input.definitionId,
  });
  return previewNeoFormEdit({
    definition: JSON.parse(draft.canonicalJson),
    expectedDigest: input.expectedDigest,
    formKey: input.formKey,
    operations: input.operations,
  });
}

export async function saveNeoFormEdit(
  db: AppDatabase, actorUserId: string, input: StoredFormEdit & { confirmedDigest: string },
) {
  const context = await resolveNeoCoreTenantContext(db, {
    actorUserId, workspaceId: input.workspaceId, permission: "programme.manage",
  });
  return await db.transaction(async (tx) => {
    const locked = await tx.queryOne<{ id: string }>(
      "SELECT id FROM neo_application_definitions WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
      [context.workspaceId, input.definitionId],
    );
    if (!locked) throw new NeoFormEditError("invalid_edit", "The application definition is unavailable.");
    const preview = await previewStoredNeoFormEdit(tx, context.actorUserId, input);
    if (preview.digest !== input.confirmedDigest) {
      throw new NeoFormEditError("stale_draft", "Review the exact form changes before saving.");
    }
    const updated = await updateNeoApplicationDraft(tx, {
      actorUserId: context.actorUserId,
      workspaceId: context.workspaceId,
      definitionId: locked.id,
      definition: preview.definition,
    });
    if (preview.digest !== preview.baseDigest) {
      await tx.execute(
        "UPDATE neo_application_definitions SET form_publish_requires_confirmation = TRUE WHERE workspace_id = $1 AND id = $2",
        [context.workspaceId, locked.id],
      );
    }
    return updated;
  });
}

function key(value: unknown): string {
  if (typeof value !== "string" || !KEY.test(value)) throw new NeoFormEditError("invalid_edit", "Invalid form or question key.");
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    || Object.values(Object.getOwnPropertyDescriptors(value)).some((descriptor) => descriptor.get || descriptor.set)) {
    throw new NeoFormEditError("invalid_edit", "Form edits must use plain JSON objects.");
  }
  return value as Record<string, unknown>;
}

function allowOnly(edit: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(edit).some((field) => !keys.includes(field))) {
    throw new NeoFormEditError("invalid_edit", "Unexpected form edit properties.");
  }
}
