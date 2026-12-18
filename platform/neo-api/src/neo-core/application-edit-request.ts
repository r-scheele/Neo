import type { NeoApplicationDefinition } from "./application-definition";
import { previewNeoFormEdit } from "./form-editing";

export class NeoApplicationEditError extends Error {
  constructor(readonly code: "invalid_request" | "confirmation_required" | "stale_preview" | "migration_required", message: string) {
    super(message);
    this.name = "NeoApplicationEditError";
  }
}

export function normalizeApplicationEditRequest(value: unknown): string {
  if (typeof value !== "string" || value.length > 500 || !value.trim() || /[\r\n;]/.test(value.trim())) {
    throw new NeoApplicationEditError("invalid_request", "Describe one application change or report in up to 500 characters.");
  }
  return value.trim().replace(/[.!?]$/, "").trim();
}

export function requestsUnpaidReport(request: string): boolean {
  return /^(?:show|list) (?:(?:all )?unpaid (?:participants|applicants|registrations)|(?:everyone|(?:all )?(?:participants|applicants|registrations)) who (?:has|have) not completed (?:their )?payment)$/i.test(request);
}

export function planNeoApplicationEdit(input: {
  definition: NeoApplicationDefinition; digest: string; request: string; formKey: string; timezone: string; now: number;
}) {
  const { definition, digest, formKey, timezone, now } = input;
  const request = normalizeApplicationEditRequest(input.request);
  const form = definition.forms.find(({ key }) => key === formKey);
  const record = definition.records.find(({ key }) => key === form?.recordKey);
  if (!form || !record) throw new NeoApplicationEditError("invalid_request", "Choose a form from the current published version.");
  if (/\b(?:and|then|also)\s+(?:add|make|remove|show|list|close|increase|publish|set|change)\b/i.test(request)) {
    throw new NeoApplicationEditError("invalid_request", "Send one change at a time.");
  }
  const fields = record.fields.filter(({ key }) => form.sections.some(({ fields }) => fields.includes(key)));
  const normalize = (value: string) => value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/ +/g, " ");
  const fieldFor = (name: string) => {
    const matches = fields.filter(({ key, label }) => [key, label].some((value) => normalize(value) === normalize(name)));
    if (matches.length !== 1) throw new NeoApplicationEditError("invalid_request", "Use the exact label of one question on the selected form.");
    return matches[0]!;
  };
  const add = /^add (?:an? )?([\p{L}\p{N}][\p{L}\p{N} -]{0,79}) (?:question|field)$/iu.exec(request);
  const optional = /^make (?:the )?(.+?) optional$/i.exec(request);
  const remove = /^remove (?:the )?(.+?)(?: (?:question|field))?$/i.exec(request);
  const conditional = /^(?:show (?:the )?|conditional )(.+?) (?:only )?for (.+)$/i.exec(request);
  const capacity = /^increase (?:the )?(?:registration )?capacity to ([0-9]{1,7})(?: (.+))?$/i.exec(request);
  const deadline = /^close (?:the )?registration (.+)$/i.exec(request);

  let operation: Record<string, unknown>;
  let summary: string;
  let fieldKey: string | undefined;
  if (add) {
    const label = add[1]!.trim();
    const key = normalize(label).replaceAll(" ", "_");
    const sections = form.sections.filter(({ repeatable }) => !repeatable);
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || sections.length !== 1
      || record.fields.some((field) => normalize(field.label) === normalize(label))) {
      throw new NeoApplicationEditError("invalid_request", "Use a new question label and a form with one main section.");
    }
    operation = { kind: "add_field", sectionKey: sections[0]!.key, field: { key, label, type: "text", required: false } };
    summary = `Add ${label} as an optional text question.`;
    fieldKey = key;
  } else if (optional) {
    const field = fieldFor(optional[1]!);
    if (!field.required) throw new NeoApplicationEditError("invalid_request", "That question is already optional.");
    operation = { kind: "set_required", fieldKey: field.key, required: false };
    summary = `Make ${field.label} optional.`;
    fieldKey = field.key;
  } else if (remove) {
    const field = fieldFor(remove[1]!);
    const sections = form.sections.filter(({ fields }) => fields.includes(field.key));
    if (sections.length !== 1 || sections[0]!.fields.length < 2 || form.duplicateFields?.includes(field.key)) {
      throw new NeoApplicationEditError("migration_required", "Removing this question requires a separate form migration.");
    }
    operation = { kind: "remove_field", sectionKey: sections[0]!.key, fieldKey: field.key };
    summary = `Remove ${field.label} from ${form.title}.`;
    fieldKey = field.key;
  } else if (conditional) {
    const target = fieldFor(conditional[1]!);
    const audience = normalize(conditional[2]!);
    const targetSections = form.sections.filter(({ fields }) => fields.includes(target.key));
    const choices = fields.flatMap((field) => {
      if (field.type !== "select" || field.key === target.key) return [];
      const available = targetSections.every((section) => section.fields.includes(field.key)
        || form.sections.some((candidate) => !candidate.repeatable && candidate.fields.includes(field.key)));
      return available ? (field.options ?? []).filter(({ label, value }) =>
        [label, value].some((name) => [normalize(name), normalize(name) + "s"].includes(audience)),
      ).map((option) => ({ field, option })) : [];
    });
    if (choices.length !== 1) {
      throw new NeoApplicationEditError("invalid_request", "Use one answer option already on the selected form.");
    }
    const { field, option } = choices[0]!;
    operation = { kind: "set_visibility", fieldKey: target.key, condition: { field: field.key, op: "equals", value: option.value } };
    summary = `Show ${target.label} only when ${field.label} is ${option.label}.`;
    fieldKey = target.key;
  } else if (capacity) {
    const label = definition.records.find(({ key }) => key === definition.capacity.recordKey)!.label;
    const unit = capacity[2] && normalize(capacity[2]);
    const maxApplications = Number(capacity[1]);
    if ((unit && unit !== normalize(label) && unit !== normalize(label) + "s") || maxApplications <= definition.capacity.maxRecords) {
      throw new NeoApplicationEditError("invalid_request", `Enter a capacity greater than ${definition.capacity.maxRecords} for ${label.toLowerCase()} registrations.`);
    }
    operation = { kind: "set_capacity", maxApplications };
    summary = `Increase registration capacity from ${definition.capacity.maxRecords} to ${maxApplications}.`;
  } else if (deadline) {
    const closesAt = resolveClosingTime(deadline[1]!, timezone, now);
    operation = { kind: "set_deadline", closesAt };
    summary = `Close registration on ${closesAt} (UTC). Workspace time zone: ${timezone}.`;
  } else {
    throw new NeoApplicationEditError("invalid_request", "Describe one question edit, registration deadline, or capacity increase. To run a report, try “show unpaid participants”.");
  }

  const preview = previewNeoFormEdit({ definition, expectedDigest: digest, formKey, operations: [operation] });
  if (preview.digest === digest) throw new NeoApplicationEditError("invalid_request", "That change is already published.");
  const touchesField = (page: NeoApplicationDefinition["pages"][number]) => page.components.some(({ binding, columns }) =>
    binding?.formKey === form.key || (binding?.recordKey === form.recordKey && fieldKey && columns?.includes(fieldKey)),
  );
  return {
    ...preview, summary,
    affectedPages: definition.pages.filter((page) => fieldKey ? touchesField(page) : page.components.some(({ binding }) => binding?.formKey))
      .map(({ key, title }) => ({ key, title })),
    // The lifecycle treats any capacity policy change as incompatible. The only capacity
    // operation allowed here increases the future limit and preserves all running instances.
    migrationPaths: preview.compatibility.incompatiblePaths.filter((path) => operation.kind !== "set_capacity" || path !== "capacity"),
  };
}

function resolveClosingTime(value: string, timezone: string, now: number): string {
  const invalid = () => new NeoApplicationEditError("invalid_request", "Enter a future closing time such as “next Friday 6 pm” or an exact UTC date and time.");
  const exact = /^(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?)Z$/i.exec(value);
  if (exact) {
    const ms = Date.parse(`${exact[1]}Z`);
    if (!(ms > now)) throw invalid();
    const iso = new Date(ms).toISOString();
    if (iso.slice(0, exact[1]!.length) !== exact[1]!.toUpperCase()) throw invalid();
    return iso;
  }
  const days = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  const match = /^next (\w+) (?:at )?(1[0-2]|[1-9])(?::([0-5]\d))?\s*(am|pm)$/i.exec(value);
  const day = match ? days.indexOf(match[1]!.toLowerCase()) : -1;
  if (!match || day < 0) throw invalid();
  const formatter = new Intl.DateTimeFormat("en", {
    timeZone: timezone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  });
  const wallTime = (ms: number) => {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  };
  const local = new Date(wallTime(now));
  const hour = Number(match[2]) % 12 + (match[4]!.toLowerCase() === "pm" ? 12 : 0);
  const daysAhead = (day - local.getUTCDay() + 7) % 7 || 7;
  const target = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + daysAhead, hour, Number(match[3] ?? 0));
  const oneDay = 86_400_000;
  const candidates = new Set([target - oneDay, target, target + oneDay].map((sample) => target - (wallTime(sample) - sample)));
  const matches = [...candidates].filter((candidate) => wallTime(candidate) === target);
  if (matches.length !== 1) throw invalid();
  return new Date(matches[0]!).toISOString();
}
