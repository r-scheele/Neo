import { useCallback, useEffect, useRef, useState } from "react";

import { useLocalAuth } from "@/lib/auth/local-session";

export type HomesResource<T> = {
  data: T | null;
  error: Error | null;
  loading: boolean;
  refreshing: boolean;
  refreshError: Error | null;
  refresh: () => Promise<void>;
  setData: (updater: T | ((current: T | null) => T | null)) => void;
};

/**
 * Loads one Homes resource and keeps it tied to its request key.
 *
 * The state carries the key it was loaded for, so a screen that changes its
 * request never shows the previous answer. A failed refresh keeps the data on
 * screen and reports the error separately.
 */
export function useHomesResource<T>(key: string, loader: () => Promise<T>, publicResource = false): HomesResource<T> {
  const { session } = useLocalAuth();
  const requestKey = `${session?.sessionId ?? "signed-out"}:${key}`;
  const latestKey = useRef(requestKey);
  useEffect(() => { latestKey.current = requestKey; }, [requestKey]);
  const [state, setState] = useState<{ key: string; data: T | null; error: Error | null }>({
    key: "",
    data: null,
    error: null,
  });
  const [refreshState, setRefreshState] = useState<{ key: string; refreshing: boolean; error: Error | null }>({ key: "", refreshing: false, error: null });
  const loaderRef = useRef(loader);

  useEffect(() => {
    loaderRef.current = loader;
  }, [loader]);

  useEffect(() => {
    let active = true;
    if (!session && !publicResource) return;
    loaderRef
      .current()
      .then((data) => {
        if (active) setState({ key: requestKey, data, error: null });
      })
      .catch((error: Error) => {
        if (active) setState({ key: requestKey, data: null, error });
      });
    return () => {
      active = false;
    };
  }, [requestKey, session, publicResource]);

  const refresh = useCallback(async () => {
    if (!session && !publicResource) return;
    setRefreshState({ key: requestKey, refreshing: true, error: null });
    try {
      const data = await loaderRef.current();
      if (latestKey.current === requestKey) setState({ key: requestKey, data, error: null });
    } catch (error) {
      if (latestKey.current === requestKey) setRefreshState({ key: requestKey, refreshing: false, error: error instanceof Error ? error : new Error(String(error)) });
    } finally {
      if (latestKey.current === requestKey) setRefreshState(current => ({ ...current, refreshing: false }));
    }
  }, [requestKey, session, publicResource]);

  const setData = useCallback((updater: T | ((current: T | null) => T | null)) => {
    setState((current) => ({
      key: requestKey,
      data: typeof updater === "function" ? (updater as (value: T | null) => T | null)(current.data) : updater,
      error: current.error,
    }));
  }, [requestKey]);

  const loaded = state.key === requestKey;
  return {
    data: (session || publicResource) && loaded ? state.data : null,
    error: (session || publicResource) && loaded ? state.error : null,
    loading: Boolean(session || publicResource) && !loaded,
    refreshing: refreshState.key === requestKey && refreshState.refreshing,
    refreshError: refreshState.key === requestKey ? refreshState.error : null,
    refresh,
    setData,
  };
}
