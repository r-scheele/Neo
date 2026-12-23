import {
  compileNeoApplicationDefinition,
  type NeoApplicationDefinition,
  type NeoFieldCondition,
  type NeoFieldDefinition,
} from "./application-definition";
import { NeoGenericRecordError, validateRecordData, type NeoValidationDetail } from "./generic-records";

const MAX_FORM_BYTES = 131_072;

export class NeoFormValidationError extends Error {
  constructor(public readonly path: string, message: string, public readonly detail: NeoValidationDetail) {
    super(message);
    this.name = "NeoFormValidationError";
  }
}

function formError(path: string, reason: string, message: string, field?: NeoFieldDefinition) {
  return new NeoFormValidationError(path, message, { reason, template: field ? `{label}: ${message}` : message, field });
}

type FormSection = {
  key: string;
  title?: string;
  step: number;
  repeatable?: { min: number; max: number };
  fields: NeoFieldDefinition[];
};

export type NeoVerifiedFormUpload = { name: string; mimeType: string; sizeBytes: number; fieldKey?: string };
type AnswerRow = Record<string, unknown>;

export function projectNeoForm(definition: unknown, formKey: string) {
  const compiled = compileNeoApplicationDefinition(definition);
  const form = compiled.definition.forms.find((item) => item.key === formKey);
  const record = compiled.definition.records.find((item) => item.key === form?.recordKey);
  if (!form || !record) throw formError("form", "formUnavailable", "The selected form is unavailable.");
  const fields = new Map(record.fields.map((field) => [field.key, field]));
  const sections = form.sections.map((section): FormSection => ({
    ...section,
    step: section.step ?? 1,
    fields: section.fields.map((key) => fields.get(key)!),
  }));
  for (const { fields } of sections) {
    const reference = fields.find((field) => field.type === "reference");
    if (reference) throw formError(reference.key, "relationship", "Relationship fields need a dedicated selection flow.", reference);
  }
  const pages = compiled.definition.pages.filter((page) => page.components.some((component) => component.binding?.formKey === form.key));
  const paymentKeys = new Set(pages.flatMap((page) => page.components.flatMap((component) =>
    component.type === "payment" && component.binding?.paymentRuleKey ? [component.binding.paymentRuleKey] : [],
  )));
  return {
    schemaVersion: 1 as const,
    definitionDigest: compiled.digestSha256,
    formKey: form.key,
    title: form.title,
    description: form.description,
    accentColor: form.accentColor,
    recordKey: form.recordKey,
    sections,
    steps: [...new Set(sections.map(({ step }) => step))].map((step) => ({
      step, sectionKeys: sections.filter((section) => section.step === step).map(({ key }) => key),
    })),
    pages: pages.map(({ key, title }) => ({ key, title })),
    payments: {
      currency: compiled.definition.payments.currency,
      rules: compiled.definition.payments.rules.filter((rule) => paymentKeys.has(rule.key)),
    },
  };
}

export function numberedNeoFormFields(form: ReturnType<typeof projectNeoForm>) {
  return form.sections.flatMap((section) => section.repeatable ? [] : section.fields.filter(
    (field): field is NeoFieldDefinition & { identifierPrefix: string; identifierPadding: number } =>
      field.type === "identifier" && Boolean(field.required) && !field.visibleWhen
      && Boolean(field.identifierPrefix) && field.identifierPadding !== undefined,
  ));
}

export function validateNeoFormAnswers(input: {
  definition: NeoApplicationDefinition;
  formKey: string;
  answers: unknown;
  mode: "draft" | "submit";
  verifiedUploads?: ReadonlyMap<string, NeoVerifiedFormUpload>;
  // Null marks a generated identifier that has not been issued yet.
  retainedIdentifiers?: ReadonlyMap<string, string | null>;
  retainedDraftUploads?: ReadonlyMap<string, string>;
}): Record<string, AnswerRow | AnswerRow[]> {
  if (input.mode !== "draft" && input.mode !== "submit") throw formError("mode", "mode", "Choose draft or submit validation.");
  const form = projectNeoForm(input.definition, input.formKey);
  const submitted = plainRow(input.answers, "form");
  if (Object.keys(submitted).some((key) => !form.sections.some((section) => section.key === key))) {
    throw formError("form", "unknownSection", "The submission contains an unknown section.");
  }
  const rows = new Map<string, Array<{ normalized: AnswerRow; uploadIds: Map<string, string> }>>();
  const rootValues = new Map<string, unknown>();
  const rootFields = new Map<string, NeoFieldDefinition>();

  for (const section of form.sections) {
    const value = Object.hasOwn(submitted, section.key) ? submitted[section.key] : undefined;
    const candidates = section.repeatable ? value ?? [] : [value ?? {}];
    if (!Array.isArray(candidates) || (section.repeatable && candidates.length > section.repeatable.max)) {
      throw formError(section.key, "rowCount", "The number of repeating rows is invalid.");
    }
    if (input.mode === "submit" && section.repeatable && candidates.length < section.repeatable.min) {
      throw formError(section.key, "requiredRows", "More repeating rows are required.");
    }
    const normalizedRows = Array.from(candidates, (candidate, index) => {
      const path = section.repeatable ? `${section.key}[${index}]` : section.key;
      const values = plainRow(candidate, path);
      const uploadIds = new Map<string, string>();
      const prepared: AnswerRow = Object.create(null);
      for (const [key, value] of Object.entries(values)) {
        const field = section.fields.find((field) => field.key === key);
        if (!field) throw formError(path, "unknownQuestion", "The section contains an unknown question.");
        if (field.calculateSumOf) throw formError(`${path}.${key}`, "calculated", "This value is calculated from the form answers.", field);
        if (!section.repeatable && input.retainedIdentifiers?.get(key) === null) continue;
        if (field.type === "file_upload" && value !== undefined && value !== null) {
          const upload = typeof value === "string" ? input.verifiedUploads?.get(value) : undefined;
          if (!upload && input.mode === "draft" && !section.repeatable && input.retainedDraftUploads?.get(key) === value) continue;
          if (!upload || (upload.fieldKey !== undefined && upload.fieldKey !== key)) {
            throw formError(`${path}.${key}`, "verifiedUpload", "Provide a verified upload for this question. Check the current document status.", field);
          }
          prepared[key] = { name: upload.name, mimeType: upload.mimeType, sizeBytes: upload.sizeBytes };
          uploadIds.set(key, value as string);
        } else prepared[key] = value;
      }
      const projected = {
        ...input.definition,
        records: [{ key: form.recordKey, label: form.recordKey, fields: section.fields.map((field) => ({ ...field, required: false })) }],
      };
      try {
        const normalized = validateRecordData(projected, form.recordKey, prepared);
        if (!section.repeatable) {
          for (const field of section.fields) {
            const retained = input.retainedIdentifiers?.get(field.key);
            if (retained === undefined) continue;
            if (Object.hasOwn(normalized, field.key) && normalized[field.key] !== retained) {
              throw formError(`${path}.${field.key}`, "issuedIdentifier", "An issued identifier cannot be changed.", field);
            }
            if (retained !== null) normalized[field.key] = retained;
          }
        }
        for (const field of section.fields) {
          if (!field.calculateSumOf) continue;
          const inputs = field.calculateSumOf.map((key) => normalized[key]);
          if (inputs.every((value): value is number => typeof value === "number")) {
            normalized[field.key] = inputs.reduce((sum, value) => sum + value, 0);
          }
        }
        return { normalized, uploadIds };
      } catch (error) {
        if (error instanceof NeoGenericRecordError) throw new NeoFormValidationError(path, error.message, error.detail ?? {
          reason: "invalidAnswers", template: "Check the answers in this section.",
        });
        throw error;
      }
    });
    rows.set(section.key, normalizedRows);
    if (!section.repeatable) {
      for (const field of section.fields) rootFields.set(field.key, field);
      for (const [key, value] of Object.entries(normalizedRows[0]!.normalized)) rootValues.set(key, value);
    }
  }

  const answers: Record<string, AnswerRow | AnswerRow[]> = Object.create(null);
  for (const section of form.sections) {
    const fields = new Map([...rootFields, ...section.fields.map((field) => [field.key, field] as const)]);
    const accepted = rows.get(section.key)!.map(({ normalized, uploadIds }, index) => {
      const values = new Map([...rootValues, ...Object.entries(normalized)]);
      const visibility = new Map<string, boolean>();
      const visible = (field: NeoFieldDefinition): boolean => {
        const cached = visibility.get(field.key);
        if (cached !== undefined) return cached;
        const condition = field.visibleWhen;
        const source = condition && fields.get(condition.field);
        const result = !condition || Boolean(source && visible(source) && neoFieldConditionPasses(condition, values.get(source.key)));
        visibility.set(field.key, result);
        return result;
      };
      const path = section.repeatable ? `${section.key}[${index}]` : section.key;
      const result: AnswerRow = Object.create(null);
      for (const field of section.fields) {
        const present = Object.hasOwn(normalized, field.key);
        if (!visible(field)) {
          if (present && !field.calculateSumOf) throw formError(`${path}.${field.key}`, "hidden", "This question is hidden for the supplied answers.", field);
        } else if (present) {
          if (field.calculateSumOf) {
            const value = normalized[field.key] as number;
            if (!Number.isFinite(value) || (field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) {
              throw formError(`${path}.${field.key}`, "calculatedRange", "The calculated value is outside the allowed range.", field);
            }
          }
          result[field.key] = uploadIds.get(field.key) ?? normalized[field.key];
        } else if (input.mode === "draft" && !section.repeatable && field.type === "file_upload"
          && input.retainedDraftUploads?.has(field.key)) {
          result[field.key] = input.retainedDraftUploads.get(field.key);
        } else if (input.mode === "submit" && field.required) {
          throw formError(`${path}.${field.key}`, "required", "An answer is required.", field);
        }
      }
      return result;
    });
    answers[section.key] = section.repeatable ? accepted : accepted[0]!;
  }
  if (Buffer.byteLength(JSON.stringify(answers), "utf8") > MAX_FORM_BYTES) {
    throw formError("form", "submissionTooLarge", "The submission exceeds the size limit.");
  }
  return answers;
}

export function neoFieldConditionPasses(condition: NeoFieldCondition, value: unknown): boolean {
  if (value === undefined) return false;
  if (condition.op === "exists") return true;
  if (condition.op === "gt" || condition.op === "lt") {
    return typeof value === "number" && typeof condition.value === "number"
      && (condition.op === "gt" ? value > condition.value : value < condition.value);
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return false;
  if (condition.op === "in" || condition.op === "not_in") {
    if (!Array.isArray(condition.value) || !condition.value.every((item) => typeof item === typeof value)) return false;
    const contains = condition.value.some((item) => item === value);
    return condition.op === "in" ? contains : !contains;
  }
  if (typeof condition.value !== typeof value) return false;
  return condition.op === "equals" ? value === condition.value : value !== condition.value;
}

function plainRow(value: unknown, path: string): AnswerRow {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    || Object.values(Object.getOwnPropertyDescriptors(value)).some((descriptor) => descriptor.get || descriptor.set)) {
    throw formError(path, "invalidRow", "Use a JSON object for this section.");
  }
  return value as AnswerRow;
}
