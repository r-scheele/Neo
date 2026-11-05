import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";

import { staffApi } from "@/features/homes/staff-operations/api";

/**
 * A small load helper for the staff screens. Every request carries a sequence
 * number, a slow answer never replaces a newer one, and a failed refresh keeps
 * the content on screen.
 */
export type StaffResource<T> = {
  data: T | undefined;
  loading: boolean;
  refreshing: boolean;
  error: Error | null;
  refreshError: Error | null;
  refresh: () => Promise<void>;
  retry: () => void;
  clearRefreshError: () => void;
};

export function useStaffResource<T>(key: string, load: () => Promise<T>): StaffResource<T> {
  const [state, setState] = useState<{ key: string; data?: T; error: Error | null }>({ key, error: null });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const sequence = useRef(0);
  const loader = useRef(load);
  useEffect(() => {
    loader.current = load;
  });

  const run = useCallback(
    async (mode: "initial" | "refresh") => {
      const request = ++sequence.current;
      if (mode === "initial") setLoading(true);
      else setRefreshing(true);
      try {
        const data = await loader.current();
        if (request !== sequence.current) return;
        setState({ key, data, error: null });
        setRefreshFailed(false);
      } catch (cause) {
        if (request !== sequence.current) return;
        const error = cause instanceof Error ? cause : new Error("The request could not be completed.");
        if (mode === "refresh") setRefreshFailed(true);
        else setState({ key, error });
      } finally {
        if (request === sequence.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [key],
  );

  useFocusEffect(
    useCallback(() => {
      void run("initial");
      return () => {
        sequence.current += 1;
      };
    }, [run]),
  );

  const refresh = useCallback(async () => {
    await run("refresh");
  }, [run]);

  const retry = useCallback(() => {
    void run("initial");
  }, [run]);

  const clearRefreshError = useCallback(() => setRefreshFailed(false), []);

  const current = state.key === key ? state : { key, error: null };
  return {
    data: current.data,
    loading,
    refreshing,
    error: current.error,
    refreshError: refreshFailed ? new Error("The staff records could not be refreshed.") : null,
    refresh,
    retry,
    clearRefreshError,
  };
}

export function useStaffOverview() {
  return useStaffResource("overview", () => staffApi.overview());
}


/** Back to the previous staff screen, or the hub when this route is the root. */
export function useStaffBack(fallback = "/homes/staff-operations"): () => void {
  const router = useRouter();
  return () => {
    if (router.canGoBack()) router.back();
    else router.replace(fallback as never);
  };
}
