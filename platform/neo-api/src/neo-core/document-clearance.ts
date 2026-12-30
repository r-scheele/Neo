import { createHash } from "node:crypto";
import type { IncomingUploadFile } from "../shared/uploads";

export type DocumentScanState = "pending" | "accepted" | "rejected" | "infected" | "unsupported" | "failed" | "timed_out" | "unavailable";
export type NeoDocumentInspection = ((file: Readonly<IncomingUploadFile>, signal: AbortSignal) => Promise<DocumentScanState>) & {
  waitsForAbortCleanup?: true;
};

export type LegacyDocumentScanReason = "infected" | "unsupported" | "missing" | "changed";

export const LEGACY_DOCUMENT_SCAN_REASON: Record<LegacyDocumentScanReason, string> = {
  infected: "The file did not pass its safety check.",
  unsupported: "The file type or contents cannot be checked.",
  missing: "The stored file could not be found.",
  changed: "The stored file has changed since it was uploaded.",
};

export const MAX_DOCUMENT_SCAN_ATTEMPTS = 3;
const DOCUMENT_SCAN_TIMEOUT_MS = 8_000;
const nonCleanMessages = {
  pending: "The file check is pending. Retry the upload.",
  rejected: "The file did not pass document inspection. Send another file.",
  infected: "The file did not pass document inspection because unsafe content was detected. Send another file.",
  unsupported: "The file type or contents cannot be checked. Send a supported file.",
  failed: "The file check failed. Retry the upload.",
  timed_out: "The file check timed out. Retry the upload.",
  unavailable: "Document inspection is unavailable. Try again later.",
  legacy: "The file check is pending.",
  legacy_unavailable: "The stored file could not be cleared and is unavailable.",
  exhausted: "The file check could not be completed. Start a new upload.",
  changed: "The stored file no longer matches the scan result. Upload a fresh copy.",
} satisfies Record<Exclude<DocumentScanState, "accepted"> | "legacy" | "exhausted" | "changed" | "legacy_unavailable", string>;

export class NeoDocumentClearanceError extends Error {
  readonly code: "invalid_file" | "unavailable";
  constructor(public readonly state: keyof typeof nonCleanMessages) {
    super(nonCleanMessages[state]);
    this.name = "NeoDocumentClearanceError";
    this.code = state === "rejected" || state === "infected" || state === "unsupported" ? "invalid_file" : "unavailable";
  }
}

export function documentDigest(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export type RecordedClearance = {
  scan_state: DocumentScanState | null;
  scan_digest: string | null;
  content_hash: string | null;
  legacy_scan_reason: LegacyDocumentScanReason | null;
};

export function requireDocumentClearance(revision: RecordedClearance): string {
  if (revision.legacy_scan_reason) throw new NeoDocumentClearanceError("legacy_unavailable");
  if (revision.scan_state !== "accepted") throw new NeoDocumentClearanceError(revision.scan_state ?? "legacy");
  if (!revision.scan_digest || revision.scan_digest !== revision.content_hash) throw new NeoDocumentClearanceError("legacy");
  return revision.scan_digest;
}

export function isDocumentScanState(value: string): value is DocumentScanState {
  return value === "accepted" || value === "pending" || value === "rejected" || value === "infected"
    || value === "unsupported" || value === "failed" || value === "timed_out" || value === "unavailable";
}

export async function inspectDocument(
  file: IncomingUploadFile, inspect: NeoDocumentInspection, timeoutMs = DOCUMENT_SCAN_TIMEOUT_MS, signal?: AbortSignal,
): Promise<DocumentScanState> {
  const controller = new AbortController();
  const scanSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<"timed_out">((resolve) => {
      timer = setTimeout(() => {
        if (!inspect.waitsForAbortCleanup) resolve("timed_out");
        controller.abort();
      }, timeoutMs);
    });
    const state = await Promise.race([inspect({ ...file, data: Buffer.from(file.data) }, scanSignal), timeout]);
    return scanSignal.aborted ? "timed_out" : isDocumentScanState(state) ? state : "failed";
  } catch (error) {
    if (inspect.waitsForAbortCleanup) throw error;
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}
