import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";

import { InspectionTrustError } from "./client";
import { useInspectionTrust } from "./provider";
import type { InspectionAgentCard, InspectionBooking, InspectionEvidence, InspectionReport, InspectionRequest, InspectionSlot, ListingTrustSummary } from "./types";

/**
 * The data hooks of the feature.
 *
 * Every hook keys its state by the id it was asked for, so switching listing
 * or request never shows the previous one. A failed refresh keeps what is on
 * screen and reports the error next to it.
 */

type Resource<T> = {
  data: T | undefined;
  error: Error | null;
  retry: () => void;
  refresh: () => Promise<void>;
  refreshing: boolean;
  refreshError: Error | null;
  clearRefreshError: () => void;
};

function useInspectionResource<T>(key: string | undefined, load: (signal: AbortSignal) => Promise<T>): Resource<T> {
  const [loaded, setLoaded] = useState<{ key: string; data: T }>();
  const [failed, setFailed] = useState<{ key: string; error: Error } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState<{ key: string; error: Error } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useFocusEffect(useCallback(() => {
    if (!key) return;
    const controller = new AbortController();
    load(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setLoaded({ key, data });
        setFailed(null);
      })
      .catch((error: Error) => {
        if (error.name !== "AbortError") setFailed({ key, error });
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]));

  const retry = useCallback(() => {
    setFailed(null);
    setAttempt((n) => n + 1);
  }, []);

  const refresh = useCallback(async () => {
    if (!key) return;
    setRefreshing(true);
    setRefreshFailed(null);
    try {
      const data = await load(new AbortController().signal);
      setLoaded({ key, data });
      setFailed(null);
    } catch (error) {
      // The content stays on screen. The error shows next to it.
      setRefreshFailed({ key, error: error as Error });
    } finally {
      setRefreshing(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const clearRefreshError = useCallback(() => setRefreshFailed(null), []);

  return {
    data: loaded && loaded.key === key ? loaded.data : undefined,
    error: failed && failed.key === key ? failed.error : null,
    retry,
    refresh,
    refreshing,
    refreshError: refreshFailed && refreshFailed.key === key ? refreshFailed.error : null,
    clearRefreshError,
  };
}

export function useListingTrust(listingId: string | undefined): Resource<ListingTrustSummary> {
  const client = useInspectionTrust();
  return useInspectionResource(listingId, async (signal) => await client.getTrust(listingId!, signal));
}

export function useInspectionAgents(listingId: string | undefined): Resource<{ agents: InspectionAgentCard[]; supplyAvailable: boolean }> {
  const client = useInspectionTrust();
  return useInspectionResource(listingId, async (signal) => await client.listAgents(listingId!, signal));
}

export function useInspectionRequests(): Resource<InspectionRequest[]> {
  const client = useInspectionTrust();
  return useInspectionResource("requests", async (signal) => await client.listRequests(signal));
}

export type InspectionRequestBundle = {
  request: InspectionRequest;
  slots: InspectionSlot[];
  booking?: InspectionBooking;
  evidence: InspectionEvidence[];
  report: InspectionReport | null;
  canSubmitEvidence?: boolean;
  clockOffsetMs?: number;
};

export function useInspectionRequest(requestId: string | undefined): Resource<InspectionRequestBundle> {
  const client = useInspectionTrust();
  return useInspectionResource(requestId, async (signal) => {
    const { request, slots, booking, canSubmitEvidence, serverNow } = await client.getRequest(requestId!, signal);
    const clockOffsetMs = serverNow ? Date.parse(serverNow) - Date.now() : 0;
    const [evidence, report] = await Promise.all([
      client.listEvidence(requestId!, signal),
      client.getReport(requestId!, signal),
    ]);
    return { request, slots, ...(booking ? { booking } : {}), evidence, report, canSubmitEvidence, clockOffsetMs } satisfies InspectionRequestBundle;
  });
}

/** A short sentence for an error, worded by what went wrong. */
export function inspectionErrorMessage(error: Error | null): string {
  if (!error) return "";
  if (error instanceof InspectionTrustError) {
    if (error.code === "not_connected") return "Homes could not be reached. Check your connection and try again.";
    if (error.code === "forbidden") return "You cannot do that on this inspection.";
    if (error.code === "not_found") return "That inspection record was not found.";
    return error.message;
  }
  return "Something went wrong. Try again in a moment.";
}
