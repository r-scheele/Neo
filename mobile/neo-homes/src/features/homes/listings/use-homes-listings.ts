import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";

import { fetchDraft, fetchMyListings, startDraft } from "./api";
import type { HomesListingDraft, HomesListingSummary } from "./types";

export type HomesListingsLoadState<T> = {
  data: T | undefined;
  loading: boolean;
  refreshing: boolean;
  error: Error | undefined;
  refreshError: Error | undefined;
  refresh: () => Promise<void>;
};

function asError(cause: unknown, message: string): Error {
  return cause instanceof Error ? cause : new Error(message);
}

/**
 * Loads the lister's own drafts and published listings. Each request carries a
 * number, so a slow answer can never replace a newer one.
 */
export function useMyListings(): HomesListingsLoadState<HomesListingSummary[]> {
  const [listings, setListings] = useState<HomesListingSummary[] | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [refreshError, setRefreshError] = useState<Error | undefined>(undefined);
  const requestId = useRef(0);

  const load = useCallback(async (mode: "initial" | "refresh", isActive: () => boolean) => {
    const current = ++requestId.current;
    try {
      const result = await fetchMyListings();
      if (current !== requestId.current || !isActive()) return;
      setListings(result);
      setError(undefined);
      setRefreshError(undefined);
    } catch (cause) {
      if (current !== requestId.current || !isActive()) return;
      const failure = asError(cause, "Listings could not be loaded.");
      if (mode === "refresh") setRefreshError(failure);
      else setError(failure);
    } finally {
      if (current === requestId.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useFocusEffect(useCallback(() => {
    let active = true;
    void (async () => {
      await load("initial", () => active);
    })();
    return () => {
      active = false;
      requestId.current += 1;
    };
  }, [load]));

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load("refresh", () => true);
  }, [load]);

  return { data: listings, loading, refreshing, error, refreshError, refresh };
}

/**
 * Loads one listing for the signed-in lister. The draft is the same record the
 * WhatsApp conversation uses, so the app resumes work started anywhere.
 *
 * `ensureDraft` starts a listing when there is none yet, so the guided setup
 * never opens on an empty screen.
 */
export function useListingDraft(
  listingId?: string,
  options: { ensureDraft?: boolean } = {},
): HomesListingsLoadState<HomesListingDraft | null> & { apply: (draft: HomesListingDraft) => void } {
  const ensureDraft = options.ensureDraft ?? false;
  const [state, setState] = useState<{ key: string; draft: HomesListingDraft | null | undefined }>({
    key: "",
    draft: undefined,
  });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<Error | undefined>(undefined);
  const [refreshError, setRefreshError] = useState<Error | undefined>(undefined);
  const requestId = useRef(0);
  const key = listingId ?? "";
  const requestedKey = useRef(key);

  const load = useCallback(
    async (mode: "initial" | "refresh", isActive: () => boolean) => {
      if (requestedKey.current !== key) {
        requestedKey.current = key;
        setState({ key, draft: undefined });
        setLoading(true);
        setError(undefined);
        setRefreshError(undefined);
      }
      const current = ++requestId.current;
      try {
        let result = await fetchDraft(key || undefined);
        if (result === null && ensureDraft) {
          const started = await startDraft();
          result = started.draft;
        }
        if (current !== requestId.current || !isActive()) return;
        setState({ key, draft: result });
        setError(undefined);
        setRefreshError(undefined);
      } catch (cause) {
        if (current !== requestId.current || !isActive()) return;
        const failure = asError(cause, "This listing could not be loaded.");
        if (mode === "refresh") setRefreshError(failure);
        else setError(failure);
      } finally {
        if (current === requestId.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [ensureDraft, key],
  );

  useFocusEffect(useCallback(() => {
    let active = true;
    void (async () => {
      await load("initial", () => active);
    })();
    return () => {
      active = false;
      requestId.current += 1;
    };
  }, [load]));

  const refresh = useCallback(async () => {
    setRefreshing(true);
    await load("refresh", () => true);
  }, [load]);

  const apply = useCallback((draft: HomesListingDraft) => {
    requestId.current += 1;
    setLoading(false);
    setRefreshing(false);
    setError(undefined);
    setState({ key, draft });
  }, [key]);

  // A different listing starts from a clean slate without an extra render.
  const draft = state.key === key ? state.draft : undefined;

  return { data: draft, loading, refreshing, error, refreshError, refresh, apply };
}
