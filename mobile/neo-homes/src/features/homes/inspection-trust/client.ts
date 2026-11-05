import type {
  InspectionAgentCard,
  InspectionBooking,
  InspectionEvidence,
  InspectionReport,
  InspectionRequest,
  InspectionSlot,
  ListingTrustSummary,
} from "./types";

/** The paths the backend route manifest declares, under the shared API root. */
export const INSPECTION_TRUST_BASE_PATH = "/api/homes/inspection-trust";

/**
 * The port the shared transport has to fill.
 *
 * The feature never builds its own auth, its own client or its own storage.
 * Foundation supplies one transport and the feature uses it.
 */
export type InspectionTrustRequest = {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  signal?: AbortSignal;
};

export type InspectionTrustTransport = {
  request<T>(input: InspectionTrustRequest): Promise<T>;
};

/** A failure the screens can explain to the guest. */
export class InspectionTrustError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "InspectionTrustError";
    this.code = code;
    this.status = status;
  }
}

export type InspectionTrustClient = {
  listAgents(listingId: string, signal?: AbortSignal): Promise<{ agents: InspectionAgentCard[]; supplyAvailable: boolean }>;
  getTrust(listingId: string, signal?: AbortSignal): Promise<ListingTrustSummary>;
  listRequests(signal?: AbortSignal): Promise<InspectionRequest[]>;
  createRequest(input: { listingId: string; agentId?: string; scope: string; note?: string }): Promise<InspectionRequest>;
  getRequest(requestId: string, signal?: AbortSignal): Promise<{ request: InspectionRequest; slots: InspectionSlot[]; booking: InspectionBooking | null; canSubmitEvidence?: boolean; serverNow?: string }>;
  listEvidence(requestId: string, signal?: AbortSignal): Promise<InspectionEvidence[]>;
  getReport(requestId: string, signal?: AbortSignal): Promise<InspectionReport | null>;
  uploadPhoto(input: { requestId: string; bookingId: string; base64: string; contentType: string; notes?: string; sourceEventId: string }): Promise<InspectionEvidence>;
  submitReport(input: { requestId: string; bookingId: string; summary: string; findings: string; checklist: Record<string, unknown> }): Promise<InspectionReport>;
  getPhoto(requestId: string, evidenceId: string): Promise<{ uri: string }>;
  confirm(input: { requestId: string; slotId: string; expectedQuoteVersion: number }): Promise<{ request: InspectionRequest; booking: InspectionBooking }>;
  reschedule(input: { requestId: string; bookingId: string; slotId: string }): Promise<InspectionBooking>;
  cancel(input: { requestId: string; bookingId: string; expectedCancellationFeeMinorUnits: number; reason?: string }): Promise<InspectionBooking>;
  dispute(input: { requestId: string; bookingId: string; reason: string; details?: string }): Promise<{ reportId: string; status: string }>;
};

const QUOTE_MISMATCH_MESSAGES: Record<string, string> = {
  stale_quote: "The quote changed. Read the new one before you confirm.",
  quote_expired: "This quote ran out. Ask for a new one.",
  slot_taken: "That time was taken. Pick another one.",
  request_not_confirmable: "This request is not waiting for a confirmation.",
};

export function inspectionTrustErrorMessage(code: string, fallback: string): string {
  return QUOTE_MISMATCH_MESSAGES[code] ?? fallback;
}

/**
 * The client the screens use.
 *
 * It only speaks the paths the backend route manifest declares, so a wrong
 * path fails loudly instead of quietly showing an empty screen.
 */
export function createInspectionTrustClient(transport: InspectionTrustTransport): InspectionTrustClient {
  const pending = new Map<string, string>();
  const get = async <T>(path: string, signal?: AbortSignal): Promise<T> => {
    return await transport.request<T>({ method: "GET", path: `${INSPECTION_TRUST_BASE_PATH}${path}`, signal });
  };
  const post = async <T>(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    const key = `${path}:${JSON.stringify(body)}`;
    const eventId = pending.get(key) ?? sourceEventId("inspection");
    // shortcut: retry keys cover the latest 32 unfinished actions; use screen-owned keys for longer retry history.
    if (!pending.has(key) && pending.size >= 32) pending.delete(pending.keys().next().value!);
    pending.set(key, eventId);
    const result = await transport.request<T>({ method: "POST", path: `${INSPECTION_TRUST_BASE_PATH}${path}`, body: { ...body, sourceEventId: eventId }, signal });
    pending.delete(key);
    return result;
  };

  return {
    listAgents: async (listingId, signal) =>
      await get<{ agents: InspectionAgentCard[]; supplyAvailable: boolean }>(`/listings/${encodeURIComponent(listingId)}/agents`, signal),
    getTrust: async (listingId, signal) => {
      const { trust } = await get<{ trust: ListingTrustSummary }>(`/listings/${encodeURIComponent(listingId)}/trust`, signal);
      return trust;
    },
    listRequests: async (signal) => {
      const { requests } = await get<{ requests: InspectionRequest[] }>("/requests", signal);
      return requests;
    },
    createRequest: async (input) => {
      const { request } = await post<{ request: InspectionRequest }>("/requests", input);
      return request;
    },
    getRequest: async (requestId, signal) =>
      await get<{ request: InspectionRequest; slots: InspectionSlot[]; booking: InspectionBooking | null; canSubmitEvidence?: boolean; serverNow?: string }>(`/requests/${encodeURIComponent(requestId)}`, signal),
    listEvidence: async (requestId, signal) => {
      const { evidence } = await get<{ evidence: InspectionEvidence[] }>(`/requests/${encodeURIComponent(requestId)}/evidence`, signal);
      return evidence;
    },
    getReport: async (requestId, signal) => {
      const { report } = await get<{ report: InspectionReport | null }>(`/requests/${encodeURIComponent(requestId)}/report`, signal);
      return report;
    },
    uploadPhoto: async ({ requestId, ...input }) => {
      const { evidence } = await transport.request<{ evidence: InspectionEvidence }>({ method: "POST", path: `${INSPECTION_TRUST_BASE_PATH}/requests/${encodeURIComponent(requestId)}/evidence/photo`, body: input });
      return evidence;
    },
    submitReport: async ({ requestId, ...input }) => {
      const { report } = await post<{ report: InspectionReport }>(`/requests/${encodeURIComponent(requestId)}/report`, input);
      return report;
    },
    getPhoto: async (requestId, evidenceId) => {
      const { photo } = await get<{ photo: { uri: string } }>(`/requests/${encodeURIComponent(requestId)}/evidence/${encodeURIComponent(evidenceId)}/photo`);
      return photo;
    },
    confirm: async (input) =>
      await post<{ request: InspectionRequest; booking: InspectionBooking }>(`/requests/${encodeURIComponent(input.requestId)}/confirm`, {
        slotId: input.slotId,
        expectedQuoteVersion: input.expectedQuoteVersion,
      }),
    reschedule: async (input) => {
      const { booking } = await post<{ booking: InspectionBooking }>(`/requests/${encodeURIComponent(input.requestId)}/reschedule`, {
        bookingId: input.bookingId,
        slotId: input.slotId,
      });
      return booking;
    },
    cancel: async (input) => {
      const { booking } = await post<{ booking: InspectionBooking }>(`/requests/${encodeURIComponent(input.requestId)}/cancel`, {
        bookingId: input.bookingId,
        expectedCancellationFeeMinorUnits: input.expectedCancellationFeeMinorUnits,
        ...(input.reason ? { reason: input.reason } : {}),
      });
      return booking;
    },
    dispute: async (input) =>
      await post<{ reportId: string; status: string }>(`/requests/${encodeURIComponent(input.requestId)}/dispute`, {
        bookingId: input.bookingId,
        reason: input.reason,
        ...(input.details ? { details: input.details } : {}),
      }),
  };
}

/** A source event id, so a repeated tap does not create a second request. */
export function sourceEventId(prefix: string): string {
  return `${prefix}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
}
