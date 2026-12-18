import type { NeoApplicationDefinition } from "./application-definition";

const TITLES = {
  receipt: "Payment receipt",
  invoice: "Billing invoice",
  statement: "Payment statement",
  confirmation: "Registration confirmation",
  letter: "Letter of approval",
  certificate: "Certificate of approval",
  student_id: "Student ID",
  checklist: "Completion checklist",
} as const;

export type NeoDocumentKind = keyof typeof TITLES;
export const NEO_DOCUMENT_TEMPLATE_VERSION = 1;

export class NeoDocumentError extends Error {
  constructor(public readonly code: "invalid_input" | "not_found" | "forbidden" | "conflict", message: string) {
    super(message);
    this.name = "NeoDocumentError";
  }
}

export function isNeoDocumentKind(kind: unknown): kind is NeoDocumentKind {
  return typeof kind === "string" && Object.hasOwn(TITLES, kind);
}

// Published definitions can predate the explicit record name binding.
const LEGACY_STUDENT_NAME_FIELDS: Partial<Record<NeoApplicationDefinition["identity"]["type"], string>> = {
  academy: "student_name",
};

export function legacyStudentNameField(type: NeoApplicationDefinition["identity"]["type"]): string | undefined {
  return LEGACY_STUDENT_NAME_FIELDS[type];
}

export type NeoDocumentLine = readonly [label: string, value: string];

function escapeText(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 300 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    throw new NeoDocumentError("invalid_input", "Document text is invalid.");
  }
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function renderNeoDocument(input: {
  kind: NeoDocumentKind; brand: string; serial: string; generatedAt: string; lines: readonly NeoDocumentLine[];
}) {
  if (!isNeoDocumentKind(input.kind) || !input.lines.length || input.lines.length > 70) {
    throw new NeoDocumentError("invalid_input", "The document template or its bindings are invalid.");
  }
  const title = TITLES[input.kind];
  const lines = input.lines.map(([label, value]) => `<dt>${escapeText(label)}</dt><dd>${escapeText(value)}</dd>`).join("");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>${title}</title><main><header><p>${escapeText(input.brand)}</p><h1>${title}</h1></header>
<dl><dt>Document number</dt><dd>${escapeText(input.serial)}</dd>
<dt>Generated</dt><dd>${escapeText(input.generatedAt)}</dd>${lines}</dl></main></html>`;
  if (Buffer.byteLength(html) > 65536) {
    throw new NeoDocumentError("invalid_input", "The generated document is too large.");
  }
  return html;
}
