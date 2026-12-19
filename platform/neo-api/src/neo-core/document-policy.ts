import type { NeoApplicationDefinition } from "./application-definition";
import { neoFieldConditionPasses } from "./form-validation";

const SAFE_DOCUMENT_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
const MAX_POLICY_FIELDS = 100;
const MAX_POLICY_DAYS = 3650;

export class NeoDocumentPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NeoDocumentPolicyError";
  }
}

export type NeoDocumentRule = {
  recordKey: string;
  fieldKey: string;
  validityDays: number;
  retentionDays: number;
  remindBeforeDays?: number;
};

const RULE_PROPERTIES = new Set(["recordKey", "fieldKey", "validityDays", "retentionDays", "remindBeforeDays"]);

export function compileNeoDocumentPolicy(definition: NeoApplicationDefinition, input: unknown): NeoDocumentRule[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_POLICY_FIELDS) {
    throw new NeoDocumentPolicyError("Choose between one and one hundred document questions.");
  }
  const seen = new Set<string>();
  const rules = input.map((entry): NeoDocumentRule => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || (Object.getPrototypeOf(entry) !== Object.prototype && Object.getPrototypeOf(entry) !== null)
      || Object.values(Object.getOwnPropertyDescriptors(entry)).some(({ get, set }) => get || set)
      || Object.keys(entry).some((key) => !RULE_PROPERTIES.has(key))) {
      throw new NeoDocumentPolicyError("A document policy must contain only supported properties.");
    }
    const { recordKey, fieldKey, validityDays, retentionDays, remindBeforeDays } = entry as Record<string, unknown>;
    const record = definition.records.find(({ key }) => key === recordKey);
    const field = record?.fields.find(({ key }) => key === fieldKey);
    if (!record || field?.type !== "file_upload") {
      throw new NeoDocumentPolicyError("Choose an upload question on the published record.");
    }
    if (!field.allowedMimeTypes?.length || !field.allowedMimeTypes.every((mime) => SAFE_DOCUMENT_TYPES.has(mime))) {
      throw new NeoDocumentPolicyError("Document collection accepts configured PDF, JPEG, PNG or WebP files.");
    }
    const key = `${record.key}:${field.key}`;
    if (seen.has(key)) throw new NeoDocumentPolicyError("Each upload question may have one document policy.");
    seen.add(key);
    const validity = policyDays(validityDays, 1);
    const retention = policyDays(retentionDays, validity);
    const reminder = remindBeforeDays === undefined ? undefined : policyDays(remindBeforeDays, 1, validity);
    return {
      recordKey: record.key, fieldKey: field.key, validityDays: validity, retentionDays: retention,
      ...(reminder === undefined ? {} : { remindBeforeDays: reminder }),
    };
  });
  for (const form of definition.forms) {
    const record = definition.records.find(({ key }) => key === form.recordKey);
    for (const section of form.sections) {
      for (const key of section.fields) {
        const field = record?.fields.find((field) => field.key === key && field.type === "file_upload");
        if (!field) continue;
        const configured = seen.has(`${form.recordKey}:${key}`);
        if (section.repeatable && (field.required || configured)) {
          throw new NeoDocumentPolicyError("Document requests support upload questions outside repeating rows.");
        }
        if (field.required && !configured) {
          throw new NeoDocumentPolicyError("Add a policy for each required upload question.");
        }
      }
    }
  }
  return rules.sort((left, right) => left.recordKey.localeCompare(right.recordKey) || left.fieldKey.localeCompare(right.fieldKey));
}

export function projectNeoDocumentRequirements<Rule extends Pick<NeoDocumentRule, "recordKey" | "fieldKey">>(
  definition: NeoApplicationDefinition, rules: readonly Rule[], recordKey: string, answers: Record<string, unknown>,
) {
  const record = definition.records.find(({ key }) => key === recordKey);
  if (!record) throw new NeoDocumentPolicyError("The submission record type is unavailable.");
  const fields = new Map(record.fields.map((field) => [field.key, field]));
  const visibility = new Map<string, boolean>();
  const visible = (key: string): boolean => {
    const cached = visibility.get(key);
    if (cached !== undefined) return cached;
    const condition = fields.get(key)?.visibleWhen;
    const value = condition && Object.hasOwn(answers, condition.field) ? answers[condition.field] : undefined;
    visibility.set(key, false);
    const applies = !condition || (visible(condition.field) && neoFieldConditionPasses(condition, value));
    visibility.set(key, applies);
    return applies;
  };
  return rules.filter((rule) => rule.recordKey === record.key).map((rule) => {
    const field = fields.get(rule.fieldKey);
    if (!field?.allowedMimeTypes || field.maxFileSizeBytes === undefined) {
      throw new NeoDocumentPolicyError("The published document question is unavailable.");
    }
    return {
      ...rule, label: field.label, required: field.required, applicable: visible(field.key),
      allowedMimeTypes: field.allowedMimeTypes, maxFileSizeBytes: field.maxFileSizeBytes,
    };
  });
}

function policyDays(value: unknown, minimum: number, maximum: number = MAX_POLICY_DAYS): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new NeoDocumentPolicyError("Document validity, retention and reminder days must be within the allowed range.");
  }
  return value;
}
