import { apiFetch } from "@/lib/local-api";

import { InspectionTrustError, type InspectionTrustRequest, type InspectionTrustTransport } from "./client";

/** Foundation owns the authenticated HTTP helper and canonical session. */
export function createAppInspectionTrustTransport(): InspectionTrustTransport {
  return {
    async request<T>(input: InspectionTrustRequest): Promise<T> {
      try {
        const response = await apiFetch(input.path, {
          method: input.method,
          ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
          ...(input.signal ? { signal: input.signal } : {}),
        });
        const body = await response.json().catch(() => null);
        if (!response.ok) throw new InspectionTrustError(body?.error ?? "request_failed", body?.message ?? "Homes could not complete this request.", response.status);
        if (body === null) throw new InspectionTrustError("invalid_response", "Homes returned an unreadable response. Try again.", response.status);
        return body as T;
      } catch (error) {
        if (error instanceof InspectionTrustError || (error as Error).name === "AbortError") throw error;
        throw new InspectionTrustError("not_connected", "Homes could not be reached. Check your connection and try again.");
      }
    },
  };
}
