import { createHash } from "node:crypto";

import {
  capabilityKindForPageComponent, NEO_PAGE_COLUMN_COMPONENTS, NEO_PAGE_COLUMN_TYPES,
  NEO_PAGE_COMPONENT_CONTRACT, NEO_PAGE_COMPONENT_TYPES, type NeoPageComponentType,
} from "./page-component-contract";
export const NEO_APPLICATION_DEFINITION_CONTRACT_VERSION = 1 as const;
export const NEO_APPLICATION_DEFINITION_LIMITS = {
  maxBytes: 262_144,
  maxNodes: 10_000,
  maxDepth: 24,
  maxRecords: 20,
  maxFieldsPerRecord: 40,
  maxForms: 20,
  maxSectionsPerForm: 20,
  maxFieldsPerSection: 50,
  maxRoles: 20,
  maxStages: 20,
  maxTransitionsPerStage: 20,
  maxCapabilities: 20,
  maxPages: 20,
  maxComponentsPerPage: 30,
  maxScheduledActions: 20,
  maxOptions: 50,
  maxInstalments: 24,
  maxRepeat: 100,
  maxStringLength: 2000,
} as const;

export type NeoApplicationDefinitionErrorCode =
  | "invalid_type"
  | "invalid_value"
  | "unknown_key"
  | "unsafe_expression"
  | "out_of_bounds"
  | "duplicate_key"
  | "dead_reference"
  | "cycle"
  | "unsupported_capability";

export class NeoApplicationDefinitionError extends Error {
  constructor(public readonly code: NeoApplicationDefinitionErrorCode, public readonly path: string, message: string) {
    super(message);
    this.name = "NeoApplicationDefinitionError";
  }
}

export type NeoFieldType =
  | "text" | "long_text" | "email" | "phone" | "date" | "number" | "select" | "multi_select"
  | "boolean" | "file_upload" | "reference" | "identifier";

export type NeoFieldDefinition = {
  key: string;
  label: string;
  description?: string;
  type: NeoFieldType;
  required: boolean;
  options?: Array<{ value: string; label: string }>;
  referenceRecord?: string;
  identifierPrefix?: string;
  identifierPadding?: number;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  allowedMimeTypes?: string[];
  maxFileSizeBytes?: number;
  uploadCapture?: "image" | "signature";
  calculateSumOf?: string[];
  visibleWhen?: NeoFieldCondition;
};

export type NeoFieldCondition = {
  field: string;
  op: "equals" | "not_equals" | "in" | "not_in" | "exists" | "gt" | "lt";
  value?: string | number | boolean | Array<string | number | boolean>;
};

export type NeoRecordDefinition = { key: string; label: string; description?: string; nameFieldKey?: string; fields: NeoFieldDefinition[] };
export type NeoFormSectionDefinition = {
  key: string;
  title?: string;
  step?: number;
  repeatable?: { min: number; max: number };
  fields: string[];
};
export type NeoFormDefinition = {
  key: string; title: string; description?: string; accentColor?: string; recordKey: string;
  duplicateFields?: string[]; duplicateParticipantField?: string; sections: NeoFormSectionDefinition[];
};
export type NeoRoleDefinition = { key: string; name: string; permissions: string[] };
export type NeoWorkflowTransitionDefinition = { key: string; to: string; label?: string; requiresApproval?: boolean; permission?: string };
export type NeoWorkflowStageDefinition = { key: string; label: string; kind: string; transitions: NeoWorkflowTransitionDefinition[] };
export type NeoApprovalReviewer = { roleKey: string; userId?: string };
export type NeoApprovalStep = {
  key: string;
  label: string;
  reviewers: NeoApprovalReviewer[];
  requiredApprovals: number;
  when?: { field: string; op: "gte" | "lt"; value: number };
  deadline?: { minutes: number; escalationRoleKey: string };
  allowDelegation?: boolean;
  requireStepUp?: boolean;
};
export type NeoApprovalPolicy = {
  recordKey: string;
  steps: NeoApprovalStep[];
  requiresVerifiedPayment?: boolean;
  requiredReviewedDocumentFields?: string[];
};
export type NeoWorkflowDefinition = {
  initialStage: string;
  stages: NeoWorkflowStageDefinition[];
  approvals?: NeoApprovalPolicy[];
};
export type NeoCapacityDefinition = {
  maxRecords: number;
  enforceMaxRecords?: boolean;
  recordKey: string;
  linkedRecordKey?: string;
  maxAmountMinorUnits?: number;
  registrationClosesAt?: string;
  participantLimits: Array<{ key: string; recordKey: string; minPerRecord: number; maxPerRecord: number }>;
};
export type NeoPaymentInstalmentDefinition = { key: string; label: string; amountMinorUnits: number; dueOffsetDays?: number };
export type NeoPaymentRuleDefinition = {
  key: string;
  label: string;
  schedule: "one_off" | "instalments";
  amountMinorUnits: number;
  instalments?: NeoPaymentInstalmentDefinition[];
  refundable?: boolean;
  purpose?: "booking";
};
export type NeoPaymentsDefinition = { currency: string; rules: NeoPaymentRuleDefinition[]; closeWithRegistration?: boolean };
export type NeoCapabilityDefinition = { key: string; kind: "whatsapp" | "web" | "payment" | "upload" | "notification" | "export"; required: boolean };
export type NeoPageComponentDefinition = {
  key: string;
  type: NeoPageComponentType;
  title?: string;
  capability?: string;
  binding?: { formKey?: string; recordKey?: string; paymentRuleKey?: string; workflowStageKey?: string };
  columns?: string[];
};
export type NeoPageDefinition = { key: string; title: string; description?: string; components: NeoPageComponentDefinition[] };
export type NeoScheduledActionDefinition = {
  key: string;
  trigger: {
    type: "before_deadline" | "after_submission" | "on_stage" | "before_due_date" | "on_payment_verified" | "on_capacity_reached";
    offsetDays?: number; stageKey?: string; paymentRuleKey?: string;
  };
  guard?: { type: "missing_document_answer"; fieldKey: string };
  action: { type: "notify" | "close_registration" | "expire_drafts" | "request_payment"; capability?: string };
};
export type NeoApplicationDefinition = {
  contractVersion: 1;
  identity: { name: string; type: "programme" | "academy" | "document_collection" | "group_travel" | "custom"; slug?: string; description?: string };
  records: NeoRecordDefinition[];
  forms: NeoFormDefinition[];
  roles: NeoRoleDefinition[];
  workflow: NeoWorkflowDefinition;
  capacity: NeoCapacityDefinition;
  payments: NeoPaymentsDefinition;
  capabilities: NeoCapabilityDefinition[];
  pages: NeoPageDefinition[];
  scheduledActions: NeoScheduledActionDefinition[];
};
export type CompiledNeoApplicationDefinition = {
  definition: NeoApplicationDefinition;
  canonicalJson: string;
  digestSha256: string;
};

const FORBIDDEN_KEYS = new Set(["expression", "expressions", "code", "script", "javascript", "sql", "template", "templates", "eval", "exec", "function"]);
const FIELD_TYPES: readonly NeoFieldType[] = ["text", "long_text", "email", "phone", "date", "number", "select", "multi_select", "boolean", "file_upload", "reference", "identifier"];
const CAPABILITY_KINDS = ["whatsapp", "web", "payment", "upload", "notification", "export"] as const;
const STAGE_KINDS = ["draft", "submitted", "under_review", "changes_requested", "approved", "rejected", "withdrawn", "open", "paused", "closed", "archived"] as const;
const CONDITION_OPS = ["equals", "not_equals", "in", "not_in", "exists", "gt", "lt"] as const;
const KEY_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const PERMISSION_PATTERN = /^[a-z][a-z0-9_.:-]{1,63}$/;

export function compileNeoApplicationDefinition(input: unknown): CompiledNeoApplicationDefinition {
  return compileDefinition(input, false);
}

export function compileNeoApplicationDraft(input: unknown): CompiledNeoApplicationDefinition {
  return compileDefinition(input, true);
}

function compileDefinition(input: unknown, strictDraft: boolean): CompiledNeoApplicationDefinition {
  validateJsonBoundary(input);
  const root = expectRecord(input, "$", new Set([
    "contractVersion", "identity", "records", "forms", "roles", "workflow", "capacity", "payments",
    "capabilities", "pages", "scheduledActions",
  ]));
  if (root.contractVersion !== NEO_APPLICATION_DEFINITION_CONTRACT_VERSION) {
    throw new NeoApplicationDefinitionError("invalid_value", "$.contractVersion", `Unsupported application definition contract version; expected ${NEO_APPLICATION_DEFINITION_CONTRACT_VERSION}.`);
  }
  const identity = parseIdentity(root.identity);
  const records = sortByKey(parseRecords(root.records));
  const recordMap = new Map<string, NeoRecordDefinition>(records.map((record) => [record.key, record]));
  validateRecordReferencesAndConditions(records, recordMap, strictDraft);
  const capacity = parseCapacity(root.capacity, recordMap);
  const forms = sortByKey(parseForms(root.forms, recordMap, strictDraft, capacity));
  const roles = sortByKey(parseRoles(root.roles));
  const rolePermissions = new Set(roles.flatMap((role) => role.permissions));
  const workflow = parseWorkflow(root.workflow, rolePermissions, recordMap, new Set(roles.map((role) => role.key)));
  if (workflow.approvals?.some((policy) => policy.recordKey !== capacity.recordKey)) {
    throw new NeoApplicationDefinitionError("dead_reference", "$.workflow.approvals", "Approval policies must target the programme application record.");
  }
  const payments = parsePayments(root.payments);
  if (!payments.rules.length && workflow.approvals?.some((policy) => policy.requiresVerifiedPayment)) {
    throw new NeoApplicationDefinitionError("dead_reference", "$.workflow.approvals", "Payment before approval requires a programme payment rule.");
  }
  const capabilities = sortByKey(root.capabilities === undefined ? [] : parseCapabilities(root.capabilities));
  if (!payments.rules.length && capabilities.some(({ kind }) => kind === "payment")) {
    throw new NeoApplicationDefinitionError("dead_reference", "$.payments.rules", "A payment capability requires a programme payment rule.");
  }
  const capabilityKeys = new Set(capabilities.map((capability) => capability.key));
  const formMap = new Map(forms.map((form) => [form.key, form]));
  const capabilityKinds = new Map(capabilities.map((capability) => [capability.key, capability.kind]));
  const paymentRuleKeys = new Set(payments.rules.map((rule) => rule.key));
  const stageKeys = new Set(workflow.stages.map((stage) => stage.key));
  const pages = sortByKey(root.pages === undefined ? [] : parsePages(
    root.pages, { formMap, recordMap, paymentRuleKeys, stageKeys, capabilityKinds }, strictDraft,
  ));
  const scheduledActions = sortByKey(root.scheduledActions === undefined ? [] : parseScheduledActions(root.scheduledActions, { stageKeys, paymentRuleKeys, capabilityKeys }));
  if (pages.length === 0) throw new NeoApplicationDefinitionError("invalid_value", "$.pages", "At least one application page is required.");
  const definition: NeoApplicationDefinition = {
    contractVersion: NEO_APPLICATION_DEFINITION_CONTRACT_VERSION,
    identity,
    records,
    forms,
    roles,
    workflow,
    capacity,
    payments,
    capabilities,
    pages,
    scheduledActions,
  };
  const canonicalJson = canonicalJsonString(definition);
  if (Buffer.byteLength(canonicalJson, "utf8") > NEO_APPLICATION_DEFINITION_LIMITS.maxBytes) {
    throw new NeoApplicationDefinitionError("out_of_bounds", "$", "Application definition is too large.");
  }
  const digestSha256 = createHash("sha256").update(canonicalJson, "utf8").digest("hex");
  return { definition, canonicalJson, digestSha256 };
}

function validateJsonBoundary(input: unknown): void {
  const seen = new WeakSet<object>();
  let nodes = 0;
  const visit = (value: unknown, path: string, depth: number): void => {
    nodes += 1;
    if (nodes > NEO_APPLICATION_DEFINITION_LIMITS.maxNodes) throw new NeoApplicationDefinitionError("out_of_bounds", path, "Application definition has too many values.");
    if (depth > NEO_APPLICATION_DEFINITION_LIMITS.maxDepth) throw new NeoApplicationDefinitionError("out_of_bounds", path, "Application definition nesting is too deep.");
    if (value === null) return;
    if (typeof value === "boolean" || typeof value === "number") {
      if (typeof value === "number" && !Number.isFinite(value)) throw new NeoApplicationDefinitionError("invalid_value", path, "Numbers must be finite.");
      return;
    }
    if (typeof value === "string") {
      if (value.length > NEO_APPLICATION_DEFINITION_LIMITS.maxStringLength) throw new NeoApplicationDefinitionError("out_of_bounds", path, "String is too long.");
      if (/[\u0000-\u001f\u007f]/.test(value)) throw new NeoApplicationDefinitionError("invalid_value", path, "Strings cannot contain control characters.");
      if (/<\/?script|javascript:|\{\{|\}\}/i.test(value)) throw new NeoApplicationDefinitionError("unsafe_expression", path, "Templates, scripts and executable expressions are not allowed in application definitions.");
      return;
    }
    if (typeof value === "function") throw new NeoApplicationDefinitionError("unsafe_expression", path, "Functions and executable values are not allowed in application definitions.");
    if (typeof value !== "object") throw new NeoApplicationDefinitionError("invalid_type", path, "Application definitions may only contain JSON values.");
    if (seen.has(value)) throw new NeoApplicationDefinitionError("cycle", path, "Application definition contains a cycle.");
    seen.add(value);
    if (Array.isArray(value)) {
      if (value.length > 1000) throw new NeoApplicationDefinitionError("out_of_bounds", path, "Array is too large.");
      value.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new NeoApplicationDefinitionError("invalid_type", path, "Application definitions may only contain plain JSON objects.");
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || descriptor.get || descriptor.set) throw new NeoApplicationDefinitionError("invalid_type", `${path}.${key}`, "Application definitions cannot use accessor properties.");
      if (FORBIDDEN_KEYS.has(key)) throw new NeoApplicationDefinitionError("unsafe_expression", `${path}.${key}`, "Code, scripts, SQL, templates and executable expressions are not allowed in application definitions.");
      visit((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
    }
  };
  visit(input, "$", 0);
}

function parseIdentity(value: unknown) {
  const identity = expectRecord(value, "$.identity", new Set(["name", "type", "slug", "description"]));
  const name = text(identity.name, "$.identity.name", 1, 160);
  const type = enumValue(identity.type, "$.identity.type", ["programme", "academy", "document_collection", "group_travel", "custom"] as const);
  const slug = identity.slug === undefined ? undefined : text(identity.slug, "$.identity.slug", 2, 63, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  const description = identity.description === undefined ? undefined : text(identity.description, "$.identity.description", 1, 1000);
  return { name, type, ...(slug ? { slug } : {}), ...(description ? { description } : {}) };
}

function parseRecords(value: unknown): NeoRecordDefinition[] {
  const values = array(value, "$.records", 1, NEO_APPLICATION_DEFINITION_LIMITS.maxRecords);
  const records: NeoRecordDefinition[] = [];
  const keys = new Set<string>();
  values.forEach((item, index) => {
    const path = `$.records[${index}]`;
    const record = expectRecord(item, path, new Set(["key", "label", "description", "nameFieldKey", "fields"]));
    const key = keyValue(record.key, `${path}.key`);
    if (keys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate record key: ${key}.`);
    keys.add(key);
    const label = text(record.label, `${path}.label`, 1, 160);
    const description = record.description === undefined ? undefined : text(record.description, `${path}.description`, 1, 1000);
    const fields = parseFields(record.fields, `${path}.fields`);
    const nameFieldKey = record.nameFieldKey === undefined ? undefined : keyValue(record.nameFieldKey, `${path}.nameFieldKey`);
    if (nameFieldKey && !fields.some((field) => field.key === nameFieldKey && field.type === "text" && field.required)) {
      throw new NeoApplicationDefinitionError("dead_reference", `${path}.nameFieldKey`, "The name must reference a required text field on this record.");
    }
    records.push({ key, label, ...(description ? { description } : {}), ...(nameFieldKey ? { nameFieldKey } : {}), fields });
  });
  return records;
}

function parseFields(value: unknown, path: string): NeoFieldDefinition[] {
  const values = array(value, path, 1, NEO_APPLICATION_DEFINITION_LIMITS.maxFieldsPerRecord);
  const fields: NeoFieldDefinition[] = [];
  const keys = new Set<string>();
  values.forEach((item, index) => {
    const fieldPath = `${path}[${index}]`;
    const field = expectRecord(item, fieldPath, new Set([
      "key", "label", "description", "type", "required", "options", "referenceRecord", "identifierPrefix",
      "identifierPadding", "minLength", "maxLength", "min", "max", "allowedMimeTypes", "maxFileSizeBytes", "uploadCapture", "calculateSumOf", "visibleWhen",
    ]));
    const key = keyValue(field.key, `${fieldPath}.key`);
    if (keys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${fieldPath}.key`, `Duplicate field key: ${key}.`);
    keys.add(key);
    const label = text(field.label, `${fieldPath}.label`, 1, 160);
    const description = field.description === undefined ? undefined : text(field.description, `${fieldPath}.description`, 1, 1000);
    const type = enumValue(field.type, `${fieldPath}.type`, FIELD_TYPES);
    const required = booleanValue(field.required, `${fieldPath}.required`);
    const output: NeoFieldDefinition = { key, label, ...(description ? { description } : {}), type, required };
    if (type === "select" || type === "multi_select") {
      if (field.options === undefined) throw new NeoApplicationDefinitionError("invalid_value", `${fieldPath}.options`, "Select fields require options.");
      const optionValues = array(field.options, `${fieldPath}.options`, 1, NEO_APPLICATION_DEFINITION_LIMITS.maxOptions);
      const seen = new Set<string>();
      output.options = optionValues.map((option, optionIndex) => {
        const optionPath = `${fieldPath}.options[${optionIndex}]`;
        const parsed = expectRecord(option, optionPath, new Set(["value", "label"]));
        const value = text(parsed.value, `${optionPath}.value`, 1, 100);
        if (seen.has(value)) throw new NeoApplicationDefinitionError("duplicate_key", `${optionPath}.value`, `Duplicate option value: ${value}.`);
        seen.add(value);
        return { value, label: text(parsed.label, `${optionPath}.label`, 1, 160) };
      });
      rejectPresentForType(field, ["referenceRecord", "identifierPrefix", "identifierPadding", "minLength", "maxLength", "min", "max", "allowedMimeTypes", "maxFileSizeBytes"], fieldPath, type);
    } else if (type === "reference") {
      if (field.referenceRecord === undefined) throw new NeoApplicationDefinitionError("invalid_value", `${fieldPath}.referenceRecord`, "Reference fields require referenceRecord.");
      output.referenceRecord = keyValue(field.referenceRecord, `${fieldPath}.referenceRecord`);
      rejectPresentForType(field, ["options", "identifierPrefix", "identifierPadding", "minLength", "maxLength", "min", "max", "allowedMimeTypes", "maxFileSizeBytes"], fieldPath, type);
    } else if (type === "identifier") {
      if (field.identifierPrefix !== undefined) output.identifierPrefix = text(field.identifierPrefix, `${fieldPath}.identifierPrefix`, 1, 12, /^[A-Z0-9_-]+$/);
      if (field.identifierPadding !== undefined) output.identifierPadding = integerValue(field.identifierPadding, `${fieldPath}.identifierPadding`, 0, 12);
      rejectPresentForType(field, ["options", "referenceRecord", "minLength", "maxLength", "min", "max", "allowedMimeTypes", "maxFileSizeBytes"], fieldPath, type);
    } else if (type === "file_upload") {
      if (field.allowedMimeTypes === undefined) throw new NeoApplicationDefinitionError("invalid_value", `${fieldPath}.allowedMimeTypes`, "Upload fields require allowedMimeTypes.");
      const mimeTypes = array(field.allowedMimeTypes, `${fieldPath}.allowedMimeTypes`, 1, 10).map((mime, mimeIndex) =>
        text(mime, `${fieldPath}.allowedMimeTypes[${mimeIndex}]`, 3, 100, /^[a-z]+\/[a-z0-9.+-]+$/));
      output.allowedMimeTypes = [...new Set(mimeTypes)].sort();
      output.maxFileSizeBytes = field.maxFileSizeBytes === undefined
        ? 10_485_760
        : integerValue(field.maxFileSizeBytes, `${fieldPath}.maxFileSizeBytes`, 1, 50_000_000);
      rejectPresentForType(field, ["options", "referenceRecord", "identifierPrefix", "identifierPadding", "minLength", "maxLength", "min", "max"], fieldPath, type);
    } else if (type === "number") {
      if (field.min !== undefined) output.min = integerValue(field.min, `${fieldPath}.min`, -1_000_000_000, 1_000_000_000);
      if (field.max !== undefined) output.max = integerValue(field.max, `${fieldPath}.max`, -1_000_000_000, 1_000_000_000);
      if (output.min !== undefined && output.max !== undefined && output.min > output.max) throw new NeoApplicationDefinitionError("invalid_value", `${fieldPath}.max`, "Field max must be greater than or equal to min.");
      rejectPresentForType(field, ["options", "referenceRecord", "identifierPrefix", "identifierPadding", "minLength", "maxLength", "allowedMimeTypes", "maxFileSizeBytes"], fieldPath, type);
    } else if (type === "text" || type === "long_text" || type === "email" || type === "phone") {
      if (field.minLength !== undefined) output.minLength = integerValue(field.minLength, `${fieldPath}.minLength`, 0, 2000);
      if (field.maxLength !== undefined) output.maxLength = integerValue(field.maxLength, `${fieldPath}.maxLength`, 1, 2000);
      if (output.minLength !== undefined && output.maxLength !== undefined && output.minLength > output.maxLength) throw new NeoApplicationDefinitionError("invalid_value", `${fieldPath}.maxLength`, "Field maxLength must be greater than or equal to minLength.");
      rejectPresentForType(field, ["options", "referenceRecord", "identifierPrefix", "identifierPadding", "min", "max", "allowedMimeTypes", "maxFileSizeBytes"], fieldPath, type);
    } else {
      rejectPresentForType(field, ["options", "referenceRecord", "identifierPrefix", "identifierPadding", "minLength", "maxLength", "min", "max", "allowedMimeTypes", "maxFileSizeBytes"], fieldPath, type);
    }
    if (field.uploadCapture !== undefined) {
      const capturePath = `${fieldPath}.uploadCapture`;
      if (type !== "file_upload") throw new NeoApplicationDefinitionError("invalid_value", capturePath, "Only upload fields can configure capture.");
      const capture = enumValue(field.uploadCapture, capturePath, ["image", "signature"] as const);
      const allowed = capture === "signature" ? ["image/png"] : ["image/png", "image/jpeg", "image/webp"];
      if (!output.allowedMimeTypes?.every((mimeType) => allowed.includes(mimeType))) {
        throw new NeoApplicationDefinitionError("invalid_value", capturePath, "Capture MIME types must match the image or signature format.");
      }
      output.uploadCapture = capture;
    }
    if (field.calculateSumOf !== undefined) {
      const calculationPath = `${fieldPath}.calculateSumOf`;
      if (type !== "number") throw new NeoApplicationDefinitionError("invalid_value", calculationPath, "Only number fields can calculate a sum.");
      const terms = array(field.calculateSumOf, calculationPath, 1, 12).map((term, termIndex) =>
        keyValue(term, `${calculationPath}[${termIndex}]`));
      if (new Set(terms).size !== terms.length) throw new NeoApplicationDefinitionError("duplicate_key", calculationPath, "Calculation inputs must be unique.");
      output.calculateSumOf = terms.sort();
    }
    if (field.visibleWhen !== undefined) output.visibleWhen = parseCondition(field.visibleWhen, `${fieldPath}.visibleWhen`);
    fields.push(output);
  });
  return fields;
}

function parseCondition(value: unknown, path: string): NeoFieldCondition {
  const condition = expectRecord(value, path, new Set(["field", "op", "value"]));
  const field = keyValue(condition.field, `${path}.field`);
  const op = enumValue(condition.op, `${path}.op`, CONDITION_OPS);
  if (op === "exists") {
    if (condition.value !== undefined) throw new NeoApplicationDefinitionError("invalid_value", `${path}.value`, "The exists condition does not take a value.");
    return { field, op };
  }
  if (op === "in" || op === "not_in") {
    const arrayValues = array(condition.value, `${path}.value`, 1, 50);
    const values = arrayValues.map((item, index) => scalarValue(item, `${path}.value[${index}]`));
    return { field, op, value: values };
  }
  if (op === "gt" || op === "lt") {
    if (typeof condition.value !== "number" || !Number.isFinite(condition.value)) throw new NeoApplicationDefinitionError("invalid_value", `${path}.value`, "Numeric comparison requires a number.");
    return { field, op, value: condition.value };
  }
  return { field, op, value: scalarValue(condition.value, `${path}.value`) };
}

function parseForms(
  value: unknown, recordMap: Map<string, NeoRecordDefinition>, validateNewVisibility: boolean, capacity: NeoCapacityDefinition,
): NeoFormDefinition[] {
  const values = array(value, "$.forms", 1, NEO_APPLICATION_DEFINITION_LIMITS.maxForms);
  const forms: NeoFormDefinition[] = [];
  const formKeys = new Set<string>();
  values.forEach((item, index) => {
    const path = `$.forms[${index}]`;
    const form = expectRecord(item, path, new Set(["key", "title", "description", "accentColor", "recordKey", "duplicateFields", "duplicateParticipantField", "sections"]));
    const key = keyValue(form.key, `${path}.key`);
    if (formKeys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate form key: ${key}.`);
    formKeys.add(key);
    const title = text(form.title, `${path}.title`, 1, 160);
    const description = form.description === undefined ? undefined : text(form.description, `${path}.description`, 1, 1000);
    const recordKey = keyValue(form.recordKey, `${path}.recordKey`);
    const record = recordMap.get(recordKey);
    if (!record) throw new NeoApplicationDefinitionError("dead_reference", `${path}.recordKey`, `Form references unknown record: ${recordKey}.`);
    const fieldKeys = new Set(record.fields.map((field) => field.key));
    const sections = parseSections(form.sections, `${path}.sections`, fieldKeys);
    const fields = new Map(record.fields.map((field) => [field.key, field]));
    const root = new Set(sections.filter((section) => !section.repeatable).flatMap((section) => section.fields));
    if (record.nameFieldKey && (!root.has(record.nameFieldKey) || fields.get(record.nameFieldKey)?.visibleWhen)) {
      throw new NeoApplicationDefinitionError("invalid_value", `$.records.${recordKey}.nameFieldKey`,
        `Form ${key} must always collect the record name outside repeating sections.`);
    }
    for (const section of sections) {
      const localFields = new Set(section.fields);
      for (const fieldKey of section.fields) {
        const field = fields.get(fieldKey)!;
        const sourceKey = field.visibleWhen?.field;
        if (validateNewVisibility && sourceKey && !root.has(sourceKey) && !localFields.has(sourceKey)) {
          throw new NeoApplicationDefinitionError("invalid_value", `${path}.sections.${section.key}.fields.${fieldKey}.visibleWhen`, "Visibility must use a root question or one in the same repeating row.");
        }
        for (const term of field.calculateSumOf ?? []) {
          const source = localFields.has(term) ? fields.get(term) : undefined;
          if (source?.type !== "number" || source.calculateSumOf || source.visibleWhen) {
            throw new NeoApplicationDefinitionError("invalid_value", `${path}.sections.${section.key}`, "Calculation inputs must be unconditional number questions in the same section.");
          }
        }
      }
    }
    let duplicateFields: string[] | undefined;
    if (form.duplicateFields !== undefined) {
      const duplicatePath = `${path}.duplicateFields`;
      duplicateFields = array(form.duplicateFields, duplicatePath, 1, 4).map((field, index) => keyValue(field, `${duplicatePath}[${index}]`)).sort();
      if (new Set(duplicateFields).size !== duplicateFields.length) {
        throw new NeoApplicationDefinitionError("duplicate_key", duplicatePath, "Duplicate-check questions must be unique.");
      }
      for (const key of duplicateFields) {
        const field = root.has(key) ? fields.get(key) : undefined;
        if (!field?.required || field.visibleWhen || !["text", "email", "phone", "identifier"].includes(field.type)) {
          throw new NeoApplicationDefinitionError("invalid_value", duplicatePath, "Duplicate checks require visible, required text, email, phone or identifier questions outside the roster.");
        }
      }
    }
    let duplicateParticipantField: string | undefined;
    if (form.duplicateParticipantField !== undefined) {
      const duplicatePath = `${path}.duplicateParticipantField`;
      duplicateParticipantField = keyValue(form.duplicateParticipantField, duplicatePath);
      const repeating = sections.filter((section) => section.repeatable);
      const field = fields.get(duplicateParticipantField);
      if (!capacity.participantLimits.some((limit) => limit.recordKey === recordKey)
        || repeating.length !== 1 || !repeating[0]!.fields.includes(duplicateParticipantField)
        || field?.type !== "identifier" || !field.required || field.visibleWhen) {
        throw new NeoApplicationDefinitionError("invalid_value", duplicatePath, "Choose a required, always visible identifier in the form's single programme roster.");
      }
    }
    const accentColor = form.accentColor === undefined ? undefined : text(form.accentColor, `${path}.accentColor`, 7, 7, /^#[0-9a-fA-F]{6}$/).toLowerCase();
    forms.push({
      key, title, ...(description ? { description } : {}), ...(accentColor ? { accentColor } : {}),
      ...(duplicateFields ? { duplicateFields } : {}),
      ...(duplicateParticipantField ? { duplicateParticipantField } : {}), recordKey, sections,
    });
  });
  return forms;
}

function parseSections(value: unknown, path: string, recordFieldKeys: Set<string>): NeoFormSectionDefinition[] {
  const values = array(value, path, 1, NEO_APPLICATION_DEFINITION_LIMITS.maxSectionsPerForm);
  const sectionKeys = new Set<string>();
  const usedFields = new Set<string>();
  let previousStep = 0;
  return values.map((item, index) => {
    const sectionPath = `${path}[${index}]`;
    const section = expectRecord(item, sectionPath, new Set(["key", "title", "step", "repeatable", "fields"]));
    const key = keyValue(section.key, `${sectionPath}.key`);
    if (sectionKeys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${sectionPath}.key`, `Duplicate section key: ${key}.`);
    sectionKeys.add(key);
    const title = section.title === undefined ? undefined : text(section.title, `${sectionPath}.title`, 1, 160);
    const step = section.step === undefined ? undefined : integerValue(section.step, `${sectionPath}.step`, 1, NEO_APPLICATION_DEFINITION_LIMITS.maxSectionsPerForm);
    const currentStep = step ?? 1;
    if (currentStep < previousStep || currentStep > previousStep + 1) {
      throw new NeoApplicationDefinitionError("invalid_value", `${sectionPath}.step`, "Form steps must start at one and continue in order.");
    }
    previousStep = currentStep;
    let repeatable: { min: number; max: number } | undefined;
    if (section.repeatable !== undefined) {
      const repeat = expectRecord(section.repeatable, `${sectionPath}.repeatable`, new Set(["min", "max"]));
      const min = integerValue(repeat.min, `${sectionPath}.repeatable.min`, 0, NEO_APPLICATION_DEFINITION_LIMITS.maxRepeat);
      const max = integerValue(repeat.max, `${sectionPath}.repeatable.max`, 1, NEO_APPLICATION_DEFINITION_LIMITS.maxRepeat);
      if (min > max) throw new NeoApplicationDefinitionError("invalid_value", `${sectionPath}.repeatable.max`, "repeatable.max must be greater than or equal to repeatable.min.");
      repeatable = { min, max };
    }
    const fieldRefs = array(section.fields, `${sectionPath}.fields`, 1, NEO_APPLICATION_DEFINITION_LIMITS.maxFieldsPerSection).map((field, fieldIndex) => {
      const fieldKey = keyValue(field, `${sectionPath}.fields[${fieldIndex}]`);
      if (!recordFieldKeys.has(fieldKey)) throw new NeoApplicationDefinitionError("dead_reference", `${sectionPath}.fields[${fieldIndex}]`, `Section references unknown record field: ${fieldKey}.`);
      if (usedFields.has(fieldKey)) throw new NeoApplicationDefinitionError("duplicate_key", `${sectionPath}.fields[${fieldIndex}]`, `Form field appears in more than one section: ${fieldKey}.`);
      usedFields.add(fieldKey);
      return fieldKey;
    });
    return { key, ...(title ? { title } : {}), ...(step === undefined ? {} : { step }), ...(repeatable ? { repeatable } : {}), fields: fieldRefs };
  });
}

function parseRoles(value: unknown): NeoRoleDefinition[] {
  const values = array(value, "$.roles", 1, NEO_APPLICATION_DEFINITION_LIMITS.maxRoles);
  const keys = new Set<string>();
  return values.map((item, index) => {
    const path = `$.roles[${index}]`;
    const role = expectRecord(item, path, new Set(["key", "name", "permissions"]));
    const key = keyValue(role.key, `${path}.key`);
    if (keys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate role key: ${key}.`);
    keys.add(key);
    const name = text(role.name, `${path}.name`, 1, 160);
    const permissions = array(role.permissions, `${path}.permissions`, 1, 64).map((permission, permissionIndex) =>
      text(permission, `${path}.permissions[${permissionIndex}]`, 2, 64, PERMISSION_PATTERN));
    const uniquePermissions = [...new Set(permissions)].sort();
    if (uniquePermissions.length !== permissions.length) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.permissions`, "Role permissions must be unique.");
    return { key, name, permissions: uniquePermissions };
  });
}

function parseWorkflow(
  value: unknown,
  rolePermissions: Set<string>,
  records: ReadonlyMap<string, NeoRecordDefinition>,
  roleKeys: ReadonlySet<string>,
): NeoWorkflowDefinition {
  const workflow = expectRecord(value, "$.workflow", new Set(["initialStage", "stages", "approvals"]));
  const initialStage = keyValue(workflow.initialStage, "$.workflow.initialStage");
  const stageValues = array(workflow.stages, "$.workflow.stages", 1, NEO_APPLICATION_DEFINITION_LIMITS.maxStages);
  const stageKeys = new Set<string>();
  const stages = stageValues.map((item, index) => {
    const path = `$.workflow.stages[${index}]`;
    const stage = expectRecord(item, path, new Set(["key", "label", "kind", "transitions"]));
    const key = keyValue(stage.key, `${path}.key`);
    if (stageKeys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate workflow stage key: ${key}.`);
    stageKeys.add(key);
    const label = text(stage.label, `${path}.label`, 1, 160);
    const kind = enumValue(stage.kind, `${path}.kind`, STAGE_KINDS);
    const transitionsValue = stage.transitions === undefined ? [] : array(stage.transitions, `${path}.transitions`, 0, NEO_APPLICATION_DEFINITION_LIMITS.maxTransitionsPerStage);
    const transitionKeys = new Set<string>();
    const transitions = transitionsValue.map((transitionItem, transitionIndex) => {
      const transitionPath = `${path}.transitions[${transitionIndex}]`;
      const transition = expectRecord(transitionItem, transitionPath, new Set(["key", "to", "label", "requiresApproval", "permission"]));
      const transitionKey = keyValue(transition.key, `${transitionPath}.key`);
      if (transitionKeys.has(transitionKey)) throw new NeoApplicationDefinitionError("duplicate_key", `${transitionPath}.key`, `Duplicate transition key: ${transitionKey}.`);
      transitionKeys.add(transitionKey);
      const to = keyValue(transition.to, `${transitionPath}.to`);
      const labelValue = transition.label === undefined ? undefined : text(transition.label, `${transitionPath}.label`, 1, 160);
      const requiresApproval = transition.requiresApproval === undefined ? false : booleanValue(transition.requiresApproval, `${transitionPath}.requiresApproval`);
      const permission = transition.permission === undefined ? undefined : text(transition.permission, `${transitionPath}.permission`, 2, 64, PERMISSION_PATTERN);
      if (permission && !rolePermissions.has(permission)) throw new NeoApplicationDefinitionError("dead_reference", `${transitionPath}.permission`, `Transition permission is not granted to any role: ${permission}.`);
      return { key: transitionKey, to, ...(labelValue ? { label: labelValue } : {}), requiresApproval, ...(permission ? { permission } : {}) };
    });
    return { key, label, kind, transitions };
  });
  if (!stageKeys.has(initialStage)) throw new NeoApplicationDefinitionError("dead_reference", "$.workflow.initialStage", `Initial stage does not exist: ${initialStage}.`);
  for (const [stageIndex, stage] of stages.entries()) {
    for (const [transitionIndex, transition] of stage.transitions.entries()) {
      if (!stageKeys.has(transition.to)) {
        throw new NeoApplicationDefinitionError("dead_reference", `$.workflow.stages[${stageIndex}].transitions[${transitionIndex}].to`, `Transition targets unknown stage: ${transition.to}.`);
      }
    }
  }
  const approvals = workflow.approvals === undefined ? undefined : parseApprovalPolicies(workflow.approvals, records, roleKeys);
  return {
    initialStage,
    stages: sortByKey(stages).map((stage) => ({ ...stage, transitions: sortByKey(stage.transitions) })),
    ...(approvals ? { approvals } : {}),
  };
}

function parseApprovalPolicies(
  value: unknown, records: ReadonlyMap<string, NeoRecordDefinition>, roleKeys: ReadonlySet<string>,
): NeoApprovalPolicy[] {
  const recordKeys = new Set<string>();
  const policies = array(value, "$.workflow.approvals", 1, NEO_APPLICATION_DEFINITION_LIMITS.maxRecords);
  const roleKeyAt = (value: unknown, path: string): string => {
    const key = keyValue(value, path);
    if (!roleKeys.has(key)) throw new NeoApplicationDefinitionError("dead_reference", path, "Unknown approval role.");
    return key;
  };
  return policies.map((value, index) => {
    const path = `$.workflow.approvals[${index}]`;
    const policy = expectRecord(value, path, new Set(["recordKey", "steps", "requiresVerifiedPayment", "requiredReviewedDocumentFields"]));
    const recordKey = keyValue(policy.recordKey, `${path}.recordKey`);
    const record = records.get(recordKey);
    if (!record) throw new NeoApplicationDefinitionError("dead_reference", `${path}.recordKey`, "Unknown approval record type.");
    if (recordKeys.has(recordKey)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.recordKey`, "Only one approval policy per record type is allowed.");
    recordKeys.add(recordKey);
    const stepKeys = new Set<string>();
    const steps = array(policy.steps, `${path}.steps`, 1, NEO_APPLICATION_DEFINITION_LIMITS.maxStages).map((value, index): NeoApprovalStep => {
      const stepPath = `${path}.steps[${index}]`;
      const step = expectRecord(value, stepPath, new Set(["key", "label", "reviewers", "requiredApprovals", "when", "deadline", "allowDelegation", "requireStepUp"]));
      const key = keyValue(step.key, `${stepPath}.key`);
      if (stepKeys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${stepPath}.key`, "Approval step key is already used.");
      stepKeys.add(key);
      const reviewers = array(step.reviewers, `${stepPath}.reviewers`, 1, 20).map((value, index): NeoApprovalReviewer => {
        const reviewerPath = `${stepPath}.reviewers[${index}]`;
        const reviewer = expectRecord(value, reviewerPath, new Set(["roleKey", "userId"]));
        const roleKey = roleKeyAt(reviewer.roleKey, `${reviewerPath}.roleKey`);
        const userId = reviewer.userId === undefined ? undefined : text(reviewer.userId, `${reviewerPath}.userId`, 1, 200, /^\S+$/);
        return { roleKey, ...(userId ? { userId } : {}) };
      });
      const namedUsers = reviewers.flatMap(({ userId }) => userId ? [userId] : []);
      if (new Set(namedUsers).size !== namedUsers.length) {
        throw new NeoApplicationDefinitionError("duplicate_key", `${stepPath}.reviewers`, "A named reviewer can occupy only one slot per step.");
      }
      const requiredApprovals = integerValue(step.requiredApprovals, `${stepPath}.requiredApprovals`, 1, reviewers.length);
      let when: NeoApprovalStep["when"];
      if (step.when !== undefined) {
        const whenPath = `${stepPath}.when`;
        const condition = expectRecord(step.when, whenPath, new Set(["field", "op", "value"]));
        const field = keyValue(condition.field, `${whenPath}.field`);
        const source = record.fields.find((candidate) => candidate.key === field);
        if (!source || source.type !== "number" || !source.required || source.visibleWhen) {
          throw new NeoApplicationDefinitionError("dead_reference", `${whenPath}.field`, "Approval conditions require an unconditional required number field.");
        }
        const op = enumValue(condition.op, `${whenPath}.op`, ["gte", "lt"] as const);
        const value = condition.value;
        if (typeof value !== "number" || !Number.isFinite(value) || value < (source.min ?? -Infinity) || value > (source.max ?? Infinity)) {
          throw new NeoApplicationDefinitionError("invalid_value", `${whenPath}.value`, "Approval threshold must be within the number field bounds.");
        }
        when = { field, op, value };
      }
      let deadline: NeoApprovalStep["deadline"];
      if (step.deadline !== undefined) {
        const deadlinePath = `${stepPath}.deadline`;
        const rule = expectRecord(step.deadline, deadlinePath, new Set(["minutes", "escalationRoleKey"]));
        deadline = {
          minutes: integerValue(rule.minutes, `${deadlinePath}.minutes`, 1, 90 * 24 * 60),
          escalationRoleKey: roleKeyAt(rule.escalationRoleKey, `${deadlinePath}.escalationRoleKey`),
        };
      }
      return {
        key,
        label: text(step.label, `${stepPath}.label`, 1, 160),
        reviewers,
        requiredApprovals,
        ...(when ? { when } : {}),
        ...(deadline ? { deadline } : {}),
        ...(step.allowDelegation === undefined ? {} : { allowDelegation: booleanValue(step.allowDelegation, `${stepPath}.allowDelegation`) }),
        ...(step.requireStepUp === undefined ? {} : { requireStepUp: booleanValue(step.requireStepUp, `${stepPath}.requireStepUp`) }),
      };
    });
    if (steps.every((step) => step.when)) throw new NeoApplicationDefinitionError("invalid_value", `${path}.steps`, "At least one approval step must always run.");
    const requiresVerifiedPayment = policy.requiresVerifiedPayment === undefined ? undefined
      : booleanValue(policy.requiresVerifiedPayment, `${path}.requiresVerifiedPayment`);
    const documentPath = `${path}.requiredReviewedDocumentFields`;
    const requiredReviewedDocumentFields = policy.requiredReviewedDocumentFields === undefined ? undefined
      : array(policy.requiredReviewedDocumentFields, documentPath, 1, record.fields.length).map((value, index) => {
        const field = keyValue(value, `${documentPath}[${index}]`);
        if (!record.fields.some((candidate) => candidate.key === field && candidate.type === "file_upload")) {
          throw new NeoApplicationDefinitionError("dead_reference", `${documentPath}[${index}]`, "Reviewed documents must reference an upload field.");
        }
        return field;
      }).sort();
    if (requiredReviewedDocumentFields && new Set(requiredReviewedDocumentFields).size !== requiredReviewedDocumentFields.length) {
      throw new NeoApplicationDefinitionError("duplicate_key", documentPath, "Reviewed document fields must be unique.");
    }
    return {
      recordKey, steps,
      ...(requiresVerifiedPayment === undefined ? {} : { requiresVerifiedPayment }),
      ...(requiredReviewedDocumentFields === undefined ? {} : { requiredReviewedDocumentFields }),
    };
  }).sort((left, right) => left.recordKey < right.recordKey ? -1 : left.recordKey > right.recordKey ? 1 : 0);
}

function parseCapacity(value: unknown, recordMap: Map<string, NeoRecordDefinition>): NeoCapacityDefinition {
  const capacity = expectRecord(value, "$.capacity", new Set(["maxRecords", "enforceMaxRecords", "recordKey", "linkedRecordKey", "maxAmountMinorUnits", "registrationClosesAt", "participantLimits"]));
  const maxRecords = integerValue(capacity.maxRecords, "$.capacity.maxRecords", 1, 100_000);
  const enforceMaxRecords = capacity.enforceMaxRecords === undefined ? undefined
    : booleanValue(capacity.enforceMaxRecords, "$.capacity.enforceMaxRecords");
  const recordKey = keyValue(capacity.recordKey, "$.capacity.recordKey");
  if (!recordMap.has(recordKey)) throw new NeoApplicationDefinitionError("dead_reference", "$.capacity.recordKey", `Capacity references unknown record: ${recordKey}.`);
  const linkedRecordKey = capacity.linkedRecordKey === undefined ? undefined : keyValue(capacity.linkedRecordKey, "$.capacity.linkedRecordKey");
  if (linkedRecordKey && !recordMap.has(linkedRecordKey)) {
    throw new NeoApplicationDefinitionError("dead_reference", "$.capacity.linkedRecordKey", "The linked record type does not exist.");
  }
  const maxAmountMinorUnits = capacity.maxAmountMinorUnits === undefined ? undefined : integerValue(capacity.maxAmountMinorUnits, "$.capacity.maxAmountMinorUnits", 1, 1_000_000_000_000);
  let registrationClosesAt: string | undefined;
  if (capacity.registrationClosesAt !== undefined) {
    const path = "$.capacity.registrationClosesAt";
    const timestamp = text(capacity.registrationClosesAt, path, 20, 24, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/);
    const normalized = timestamp.length === 20 ? timestamp.replace(/Z$/, ".000Z") : timestamp;
    const parsed = new Date(normalized);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== normalized) {
      throw new NeoApplicationDefinitionError("invalid_value", path, "Registration deadline must be a valid UTC timestamp.");
    }
    registrationClosesAt = normalized;
  }
  const limitValues = capacity.participantLimits === undefined ? [] : array(capacity.participantLimits, "$.capacity.participantLimits", 0, 10);
  const limitKeys = new Set<string>();
  const participantLimits = limitValues.map((item, index) => {
    const path = `$.capacity.participantLimits[${index}]`;
    const limit = expectRecord(item, path, new Set(["key", "recordKey", "minPerRecord", "maxPerRecord"]));
    const key = keyValue(limit.key, `${path}.key`);
    if (limitKeys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate participant limit key: ${key}.`);
    limitKeys.add(key);
    const limitRecordKey = keyValue(limit.recordKey, `${path}.recordKey`);
    if (!recordMap.has(limitRecordKey)) throw new NeoApplicationDefinitionError("dead_reference", `${path}.recordKey`, `Participant limit references unknown record: ${limitRecordKey}.`);
    const minPerRecord = integerValue(limit.minPerRecord, `${path}.minPerRecord`, 0, 1000);
    const maxPerRecord = integerValue(limit.maxPerRecord, `${path}.maxPerRecord`, 1, 1000);
    if (minPerRecord > maxPerRecord) throw new NeoApplicationDefinitionError("invalid_value", `${path}.maxPerRecord`, "maxPerRecord must be greater than or equal to minPerRecord.");
    return { key, recordKey: limitRecordKey, minPerRecord, maxPerRecord };
  });
  return {
    maxRecords, recordKey,
    ...(enforceMaxRecords === undefined ? {} : { enforceMaxRecords }),
    ...(linkedRecordKey ? { linkedRecordKey } : {}),
    ...(maxAmountMinorUnits !== undefined ? { maxAmountMinorUnits } : {}),
    ...(registrationClosesAt ? { registrationClosesAt } : {}),
    participantLimits: sortByKey(participantLimits),
  };
}

function parsePayments(value: unknown): NeoPaymentsDefinition {
  const payments = expectRecord(value, "$.payments", new Set(["currency", "rules", "closeWithRegistration"]));
  const currency = text(payments.currency, "$.payments.currency", 3, 3, /^[A-Z]{3}$/);
  const closeWithRegistration = payments.closeWithRegistration === undefined
    ? undefined : booleanValue(payments.closeWithRegistration, "$.payments.closeWithRegistration");
  const ruleValues = array(payments.rules, "$.payments.rules", 0, 20);
  const ruleKeys = new Set<string>();
  const rules = ruleValues.map((item, index) => {
    const path = `$.payments.rules[${index}]`;
    const rule = expectRecord(item, path, new Set(["key", "label", "schedule", "amountMinorUnits", "instalments", "refundable", "purpose"]));
    const key = keyValue(rule.key, `${path}.key`);
    if (ruleKeys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate payment rule key: ${key}.`);
    ruleKeys.add(key);
    const label = text(rule.label, `${path}.label`, 1, 160);
    const schedule = enumValue(rule.schedule, `${path}.schedule`, ["one_off", "instalments"] as const);
    const amountMinorUnits = integerValue(rule.amountMinorUnits, `${path}.amountMinorUnits`, 1, 1_000_000_000_000);
    const refundable = rule.refundable === undefined ? undefined : booleanValue(rule.refundable, `${path}.refundable`);
    const purpose = rule.purpose === undefined ? undefined : enumValue(rule.purpose, `${path}.purpose`, ["booking"] as const);
    if (purpose === "booking" && schedule !== "one_off") {
      throw new NeoApplicationDefinitionError("invalid_value", `${path}.schedule`, "Booking payment rules must be one-off.");
    }
    let instalments: NeoPaymentInstalmentDefinition[] | undefined;
    if (schedule === "one_off") {
      if (rule.instalments !== undefined) throw new NeoApplicationDefinitionError("invalid_value", `${path}.instalments`, "One-off payment rules cannot define instalments.");
    } else {
      if (rule.instalments === undefined) throw new NeoApplicationDefinitionError("invalid_value", `${path}.instalments`, "Instalment payment rules require instalments.");
      const instalmentValues = array(rule.instalments, `${path}.instalments`, 2, NEO_APPLICATION_DEFINITION_LIMITS.maxInstalments);
      const instalmentKeys = new Set<string>();
      instalments = instalmentValues.map((instalmentItem, instalmentIndex) => {
        const instalmentPath = `${path}.instalments[${instalmentIndex}]`;
        const instalment = expectRecord(instalmentItem, instalmentPath, new Set(["key", "label", "amountMinorUnits", "dueOffsetDays"]));
        const instalmentKey = keyValue(instalment.key, `${instalmentPath}.key`);
        if (instalmentKeys.has(instalmentKey)) throw new NeoApplicationDefinitionError("duplicate_key", `${instalmentPath}.key`, `Duplicate instalment key: ${instalmentKey}.`);
        instalmentKeys.add(instalmentKey);
        const instalmentLabel = text(instalment.label, `${instalmentPath}.label`, 1, 160);
        const instalmentAmount = integerValue(instalment.amountMinorUnits, `${instalmentPath}.amountMinorUnits`, 1, 1_000_000_000_000);
        const dueOffsetDays = instalment.dueOffsetDays === undefined ? undefined : integerValue(instalment.dueOffsetDays, `${instalmentPath}.dueOffsetDays`, 0, 365);
        return { key: instalmentKey, label: instalmentLabel, amountMinorUnits: instalmentAmount, ...(dueOffsetDays !== undefined ? { dueOffsetDays } : {}) };
      });
      const total = instalments.reduce((sum, instalment) => sum + instalment.amountMinorUnits, 0);
      if (total !== amountMinorUnits) throw new NeoApplicationDefinitionError("invalid_value", `${path}.instalments`, "Instalment amounts must sum to the payment rule amount.");
    }
    return {
      key, label, schedule, amountMinorUnits, ...(instalments ? { instalments } : {}),
      ...(refundable !== undefined ? { refundable } : {}), ...(purpose ? { purpose } : {}),
    };
  });
  return { currency, rules: sortByKey(rules), ...(closeWithRegistration !== undefined ? { closeWithRegistration } : {}) };
}

function parseCapabilities(value: unknown): NeoCapabilityDefinition[] {
  const values = array(value, "$.capabilities", 0, NEO_APPLICATION_DEFINITION_LIMITS.maxCapabilities);
  const keys = new Set<string>();
  return values.map((item, index) => {
    const path = `$.capabilities[${index}]`;
    const capability = expectRecord(item, path, new Set(["key", "kind", "required"]));
    const key = keyValue(capability.key, `${path}.key`);
    if (keys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate capability key: ${key}.`);
    keys.add(key);
    if (typeof capability.kind !== "string" || !(CAPABILITY_KINDS as readonly string[]).includes(capability.kind)) {
      throw new NeoApplicationDefinitionError("unsupported_capability", `${path}.kind`, `Unsupported application capability kind: ${String(capability.kind)}.`);
    }
    const kind = capability.kind as NeoCapabilityDefinition["kind"];
    const required = capability.required === undefined ? false : booleanValue(capability.required, `${path}.required`);
    return { key, kind, required };
  });
}

function parsePages(
  value: unknown,
  refs: {
    formMap: Map<string, NeoFormDefinition>; recordMap: Map<string, NeoRecordDefinition>;
    paymentRuleKeys: Set<string>; stageKeys: Set<string>; capabilityKinds: Map<string, NeoCapabilityDefinition["kind"]>;
  },
  strictDraft: boolean,
): NeoPageDefinition[] {
  const values = array(value, "$.pages", 1, NEO_APPLICATION_DEFINITION_LIMITS.maxPages);
  const pageKeys = new Set<string>();
  return values.map((item, index) => {
    const path = `$.pages[${index}]`;
    const page = expectRecord(item, path, new Set(["key", "title", "description", "components"]));
    const key = keyValue(page.key, `${path}.key`);
    if (pageKeys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate page key: ${key}.`);
    pageKeys.add(key);
    const title = text(page.title, `${path}.title`, 1, 160);
    const description = page.description === undefined ? undefined : text(page.description, `${path}.description`, 1, 1000);
    const componentValues = array(page.components, `${path}.components`, 1, NEO_APPLICATION_DEFINITION_LIMITS.maxComponentsPerPage);
    const componentKeys = new Set<string>();
    const components = componentValues.map((componentItem, componentIndex) => {
      const componentPath = `${path}.components[${componentIndex}]`;
      const component = expectRecord(componentItem, componentPath, new Set(["key", "type", "title", "capability", "binding", "columns"]));
      const componentKey = keyValue(component.key, `${componentPath}.key`);
      if (componentKeys.has(componentKey)) throw new NeoApplicationDefinitionError("duplicate_key", `${componentPath}.key`, `Duplicate page component key: ${componentKey}.`);
      componentKeys.add(componentKey);
      const componentTitle = component.title === undefined ? undefined : text(component.title, `${componentPath}.title`, 1, 160);
      const type = enumValue(component.type, `${componentPath}.type`, NEO_PAGE_COMPONENT_TYPES);
      const capability = component.capability === undefined ? undefined : keyValue(component.capability, `${componentPath}.capability`);
      if (capability && !refs.capabilityKinds.has(capability)) throw new NeoApplicationDefinitionError("dead_reference", `${componentPath}.capability`, `Component references unknown capability: ${capability}.`);
      if (strictDraft && capability && refs.capabilityKinds.get(capability) !== capabilityKindForPageComponent(type)) {
        throw new NeoApplicationDefinitionError("unsupported_capability", `${componentPath}.capability`,
          `${type} components require a ${capabilityKindForPageComponent(type)} capability.`);
      }
      let binding: NeoPageComponentDefinition["binding"];
      if (component.binding !== undefined) {
        const bindingRecord = expectRecord(component.binding, `${componentPath}.binding`, new Set(["formKey", "recordKey", "paymentRuleKey", "workflowStageKey"]));
        const formKey = bindingRecord.formKey === undefined ? undefined : keyValue(bindingRecord.formKey, `${componentPath}.binding.formKey`);
        const recordKey = bindingRecord.recordKey === undefined ? undefined : keyValue(bindingRecord.recordKey, `${componentPath}.binding.recordKey`);
        const paymentRuleKey = bindingRecord.paymentRuleKey === undefined ? undefined : keyValue(bindingRecord.paymentRuleKey, `${componentPath}.binding.paymentRuleKey`);
        const workflowStageKey = bindingRecord.workflowStageKey === undefined ? undefined : keyValue(bindingRecord.workflowStageKey, `${componentPath}.binding.workflowStageKey`);
        if (formKey && !refs.formMap.has(formKey)) throw new NeoApplicationDefinitionError("dead_reference", `${componentPath}.binding.formKey`, `Component references unknown form: ${formKey}.`);
        if (recordKey && !refs.recordMap.has(recordKey)) throw new NeoApplicationDefinitionError("dead_reference", `${componentPath}.binding.recordKey`, `Component references unknown record: ${recordKey}.`);
        if (paymentRuleKey && !refs.paymentRuleKeys.has(paymentRuleKey)) throw new NeoApplicationDefinitionError("dead_reference", `${componentPath}.binding.paymentRuleKey`, `Component references unknown payment rule: ${paymentRuleKey}.`);
        if (workflowStageKey && !refs.stageKeys.has(workflowStageKey)) throw new NeoApplicationDefinitionError("dead_reference", `${componentPath}.binding.workflowStageKey`, `Component references unknown workflow stage: ${workflowStageKey}.`);
        binding = { ...(formKey ? { formKey } : {}), ...(recordKey ? { recordKey } : {}), ...(paymentRuleKey ? { paymentRuleKey } : {}), ...(workflowStageKey ? { workflowStageKey } : {}) };
      }
      const requiredBinding = NEO_PAGE_COMPONENT_CONTRACT[type].binding;
      if (requiredBinding && !binding?.[requiredBinding]) {
        throw new NeoApplicationDefinitionError("invalid_value", `${componentPath}.binding.${requiredBinding}`,
          `${type} components require a ${requiredBinding.slice(0, -3)} binding.`);
      }
      if (!requiredBinding && binding) {
        throw new NeoApplicationDefinitionError("invalid_value", `${componentPath}.binding`, `${type} components cannot declare a binding.`);
      }
      if (strictDraft && binding && Object.keys(binding).some((key) => key !== requiredBinding)) {
        throw new NeoApplicationDefinitionError("invalid_value", `${componentPath}.binding`, "The component includes an unsupported binding.");
      }
      if (strictDraft && binding?.formKey) {
        const form = refs.formMap.get(binding.formKey)!;
        const fields = new Set(form.sections.flatMap((section) => section.fields));
        if (refs.recordMap.get(form.recordKey)?.fields.some((field) => fields.has(field.key) && field.type === "reference")) {
          throw new NeoApplicationDefinitionError("invalid_value", `${componentPath}.binding.formKey`,
            "Relationship questions require a dedicated selection interface.");
        }
      }
      let columns: string[] | undefined;
      if (component.columns !== undefined) {
        const record = binding?.recordKey ? refs.recordMap.get(binding.recordKey) : undefined;
        if (!record || !NEO_PAGE_COLUMN_COMPONENTS.has(type)) {
          throw new NeoApplicationDefinitionError("invalid_value", `${componentPath}.columns`, "Only record display components can select columns.");
        }
        columns = array(component.columns, `${componentPath}.columns`, 1, 8).map((item, index) => {
          const key = keyValue(item, `${componentPath}.columns[${index}]`);
          if (!record.fields.some((field) => field.key === key && NEO_PAGE_COLUMN_TYPES.has(field.type))) {
            throw new NeoApplicationDefinitionError("invalid_value", `${componentPath}.columns[${index}]`, "Column must be a displayable field of the bound record.");
          }
          return key;
        });
        if (new Set(columns).size !== columns.length) throw new NeoApplicationDefinitionError("duplicate_key", `${componentPath}.columns`, "Columns must be unique.");
      }
      return { key: componentKey, type, ...(componentTitle ? { title: componentTitle } : {}), ...(capability ? { capability } : {}),
        ...(binding ? { binding } : {}), ...(columns ? { columns } : {}) };
    });
    return { key, title, ...(description ? { description } : {}), components };
  });
}

function parseScheduledActions(
  value: unknown,
  refs: { stageKeys: Set<string>; paymentRuleKeys: Set<string>; capabilityKeys: Set<string> },
): NeoScheduledActionDefinition[] {
  const values = array(value, "$.scheduledActions", 0, NEO_APPLICATION_DEFINITION_LIMITS.maxScheduledActions);
  const keys = new Set<string>();
  return values.map((item, index) => {
    const path = `$.scheduledActions[${index}]`;
    const scheduled = expectRecord(item, path, new Set(["key", "trigger", "guard", "action"]));
    const key = keyValue(scheduled.key, `${path}.key`);
    if (keys.has(key)) throw new NeoApplicationDefinitionError("duplicate_key", `${path}.key`, `Duplicate scheduled action key: ${key}.`);
    keys.add(key);
    const triggerRecord = expectRecord(scheduled.trigger, `${path}.trigger`, new Set(["type", "offsetDays", "stageKey", "paymentRuleKey"]));
    const triggerType = enumValue(triggerRecord.type, `${path}.trigger.type`, ["before_deadline", "after_submission", "on_stage", "before_due_date", "on_payment_verified", "on_capacity_reached"] as const);
    const offsetDays = triggerRecord.offsetDays === undefined ? undefined : integerValue(triggerRecord.offsetDays, `${path}.trigger.offsetDays`, -365, 365);
    const stageKey = triggerRecord.stageKey === undefined ? undefined : keyValue(triggerRecord.stageKey, `${path}.trigger.stageKey`);
    const paymentRuleKey = triggerRecord.paymentRuleKey === undefined ? undefined : keyValue(triggerRecord.paymentRuleKey, `${path}.trigger.paymentRuleKey`);
    if (stageKey && !refs.stageKeys.has(stageKey)) throw new NeoApplicationDefinitionError("dead_reference", `${path}.trigger.stageKey`, `Scheduled trigger references unknown workflow stage: ${stageKey}.`);
    if (paymentRuleKey && !refs.paymentRuleKeys.has(paymentRuleKey)) throw new NeoApplicationDefinitionError("dead_reference", `${path}.trigger.paymentRuleKey`, `Scheduled trigger references unknown payment rule: ${paymentRuleKey}.`);
    if (triggerType === "on_stage" && !stageKey) throw new NeoApplicationDefinitionError("invalid_value", `${path}.trigger.stageKey`, "on_stage triggers require stageKey.");
    if (triggerType === "before_due_date" && !paymentRuleKey) throw new NeoApplicationDefinitionError("invalid_value", `${path}.trigger.paymentRuleKey`, "before_due_date triggers require paymentRuleKey.");
    if (triggerType !== "on_stage" && stageKey) throw new NeoApplicationDefinitionError("invalid_value", `${path}.trigger.stageKey`, `${triggerType} triggers cannot set stageKey.`);
    if (triggerType !== "before_due_date" && paymentRuleKey) throw new NeoApplicationDefinitionError("invalid_value", `${path}.trigger.paymentRuleKey`, `${triggerType} triggers cannot set paymentRuleKey.`);
    let guard: NeoScheduledActionDefinition["guard"];
    if (scheduled.guard !== undefined) {
      const guardPath = `${path}.guard`;
      const record = expectRecord(scheduled.guard, guardPath, new Set(["type", "fieldKey"]));
      guard = {
        type: enumValue(record.type, `${guardPath}.type`, ["missing_document_answer"] as const),
        fieldKey: keyValue(record.fieldKey, `${guardPath}.fieldKey`),
      };
    }
    const actionRecord = expectRecord(scheduled.action, `${path}.action`, new Set(["type", "capability"]));
    const actionType = enumValue(actionRecord.type, `${path}.action.type`, ["notify", "close_registration", "expire_drafts", "request_payment"] as const);
    const capability = actionRecord.capability === undefined ? undefined : keyValue(actionRecord.capability, `${path}.action.capability`);
    if (capability && !refs.capabilityKeys.has(capability)) throw new NeoApplicationDefinitionError("dead_reference", `${path}.action.capability`, `Scheduled action references unknown capability: ${capability}.`);
    return {
      key,
      trigger: { type: triggerType, ...(offsetDays !== undefined ? { offsetDays } : {}), ...(stageKey ? { stageKey } : {}), ...(paymentRuleKey ? { paymentRuleKey } : {}) },
      ...(guard ? { guard } : {}),
      action: { type: actionType, ...(capability ? { capability } : {}) },
    };
  });
}

function validateRecordReferencesAndConditions(
  records: NeoRecordDefinition[], recordMap: Map<string, NeoRecordDefinition>, validateNewVisibility: boolean,
): void {
  const edges = new Map<string, string[]>();
  for (const record of records) {
    const referenced: string[] = [];
    const fieldMap = new Map(record.fields.map((field) => [field.key, field]));
    for (const field of record.fields) {
      if (field.type === "reference" && field.referenceRecord) {
        if (!recordMap.has(field.referenceRecord)) {
          const recordIndex = records.findIndex((candidate) => candidate.key === record.key);
          const fieldIndex = record.fields.findIndex((candidate) => candidate.key === field.key);
          throw new NeoApplicationDefinitionError("dead_reference", `$.records[${recordIndex}].fields[${fieldIndex}].referenceRecord`, `Field references unknown record: ${field.referenceRecord}.`);
        }
        if (field.referenceRecord === record.key) {
          const recordIndex = records.findIndex((candidate) => candidate.key === record.key);
          const fieldIndex = record.fields.findIndex((candidate) => candidate.key === field.key);
          throw new NeoApplicationDefinitionError("cycle", `$.records[${recordIndex}].fields[${fieldIndex}].referenceRecord`, "Record relationship cannot reference its own record.");
        }
        referenced.push(field.referenceRecord);
      }
      if (field.visibleWhen) {
        const target = fieldMap.get(field.visibleWhen.field);
        const path = `$.records[recordKey=${record.key}].fields[${field.key}].visibleWhen`;
        if (!target) {
          throw new NeoApplicationDefinitionError("dead_reference", `${path}.field`, `Condition references unknown field: ${field.visibleWhen.field}.`);
        }
        if (target.key === field.key) {
          throw new NeoApplicationDefinitionError("cycle", `${path}.field`, "A field condition cannot reference itself.");
        }
        if (validateNewVisibility) validateVisibilityOperand(field.visibleWhen, target, path);
      }
    }
    edges.set(record.key, referenced);
    detectDependencyCycles(record.fields.map((field) => ({
      key: field.key,
      dependsOn: field.visibleWhen ? [field.visibleWhen.field] : [],
    })), record.key);
  }
  detectNamedCycles(edges, "$.records", "Record relationships form a cycle");
}

function validateVisibilityOperand(condition: NeoFieldCondition, field: NeoFieldDefinition, path: string): void {
  if (condition.op === "exists") return;
  if ((condition.op === "gt" || condition.op === "lt") && field.type !== "number") {
    throw new NeoApplicationDefinitionError("invalid_value", `${path}.op`, "Numeric visibility comparisons require a number question.");
  }
  if (field.type === "multi_select" || field.type === "file_upload" || field.type === "reference") {
    throw new NeoApplicationDefinitionError("invalid_value", `${path}.op`, "This question only supports a presence check.");
  }
  const values = Array.isArray(condition.value) ? condition.value : [condition.value];
  const operandType = field.type === "number" || field.type === "boolean" ? field.type : "string";
  if (values.some((value) => typeof value !== operandType)) {
    throw new NeoApplicationDefinitionError("invalid_value", `${path}.value`, "Visibility values must match the source question type.");
  }
  if (field.type === "select" && values.some((value) => !field.options?.some((option) => option.value === value))) {
    throw new NeoApplicationDefinitionError("invalid_value", `${path}.value`, "Visibility values must use an available option.");
  }
}

function detectDependencyCycles(fields: Array<{ key: string; dependsOn: string[] }>, recordKey: string): void {
  const map = new Map(fields.map((field) => [field.key, field.dependsOn]));
  const visit = (key: string, stack: string[], seen: Set<string>): void => {
    if (stack.includes(key)) {
      throw new NeoApplicationDefinitionError("cycle", `$.records[recordKey=${recordKey}].fields[${key}].visibleWhen`, "Field visibility conditions form a cycle.");
    }
    if (seen.has(key)) return;
    seen.add(key);
    for (const dependency of map.get(key) ?? []) visit(dependency, [...stack, key], seen);
  };
  for (const field of fields) visit(field.key, [], new Set());
}

function detectNamedCycles(edges: Map<string, string[]>, path: string, message: string): void {
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (node: string, stack: string[]): void => {
    const current = state.get(node) ?? 0;
    if (current === 1) throw new NeoApplicationDefinitionError("cycle", path, `${message}: ${[...stack, node].join(" -> ")}.`);
    if (current === 2) return;
    state.set(node, 1);
    for (const next of edges.get(node) ?? []) visit(next, [...stack, node]);
    state.set(node, 2);
  };
  for (const node of edges.keys()) visit(node, []);
}

function rejectPresentForType(field: Record<string, unknown>, keys: string[], path: string, type: NeoFieldType): void {
  for (const key of keys) {
    if (field[key] !== undefined) throw new NeoApplicationDefinitionError("unknown_key", `${path}.${key}`, `Field key ${key} is not supported for field type ${type}.`);
  }
}

function expectRecord(value: unknown, path: string, allowed: Set<string>): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new NeoApplicationDefinitionError("invalid_type", path, "Expected an object.");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) throw new NeoApplicationDefinitionError("unsafe_expression", `${path}.${key}`, "Executable expressions are not allowed.");
    if (!allowed.has(key)) throw new NeoApplicationDefinitionError("unknown_key", `${path}.${key}`, `Unknown key: ${key}.`);
  }
  return record;
}

function array(value: unknown, path: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value)) throw new NeoApplicationDefinitionError("invalid_type", path, "Expected an array.");
  if (value.length < min || value.length > max) throw new NeoApplicationDefinitionError("out_of_bounds", path, `Array length must be between ${min} and ${max}.`);
  return value;
}

function text(value: unknown, path: string, min: number, max: number, pattern?: RegExp): string {
  if (typeof value !== "string") throw new NeoApplicationDefinitionError("invalid_type", path, "Expected a string.");
  if (value.length < min || value.length > max) throw new NeoApplicationDefinitionError("out_of_bounds", path, `String length must be between ${min} and ${max}.`);
  if (pattern && !pattern.test(value)) throw new NeoApplicationDefinitionError("invalid_value", path, "String format is invalid.");
  return value;
}

function keyValue(value: unknown, path: string): string {
  return text(value, path, 1, 64, KEY_PATTERN);
}

function integerValue(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new NeoApplicationDefinitionError("invalid_type", path, "Expected an integer.");
  if (value < min || value > max) throw new NeoApplicationDefinitionError("out_of_bounds", path, `Integer must be between ${min} and ${max}.`);
  return value;
}

function booleanValue(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw new NeoApplicationDefinitionError("invalid_type", path, "Expected a boolean.");
  return value;
}

function enumValue<T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== "string") throw new NeoApplicationDefinitionError("invalid_type", path, "Expected a string enum value.");
  if (!(values as readonly string[]).includes(value)) throw new NeoApplicationDefinitionError("invalid_value", path, `Unsupported value: ${value}.`);
  return value as T;
}

function scalarValue(value: unknown, path: string): string | number | boolean {
  if (typeof value === "string") return text(value, path, 0, 500);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new NeoApplicationDefinitionError("invalid_value", path, "Expected a finite number.");
    return value;
  }
  if (typeof value === "boolean") return value;
  throw new NeoApplicationDefinitionError("invalid_type", path, "Condition value must be a string, number or boolean.");
}

function sortByKey<T extends { key: string }>(values: T[]): T[] {
  return [...values].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

export function canonicalJsonString(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonString).join(",")}]`;
  if (typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJsonString(object[key])}`).join(",")}}`;
  }
  throw new NeoApplicationDefinitionError("invalid_type", "$", "Application definition contains a non-JSON value.");
}
