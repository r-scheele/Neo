import { useCallback, useEffect, useMemo, useState } from "react";

import { createAccessPassClient, type AccessPassClient } from "./client";
import type { AccessPassCheckout, AccessPassHistory, AccessPassOverview } from "./types";

let sharedClient: AccessPassClient | null = null;

/** One client for the app. The host owns the base URL and the session token. */
export function accessPassClient(): AccessPassClient {
  if (!sharedClient) sharedClient = createAccessPassClient();
  return sharedClient;
}

/**
 * The offers, the active pass and the current benefit policy. State is keyed
 * by request, so a failed refresh keeps the last good list on screen and
 * reports the failure separately.
 */
export function useAccessPassOverview(client: AccessPassClient = accessPassClient()) {
  const [loaded, setLoaded] = useState<AccessPassOverview>();
  const [failed, setFailed] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState<Error | null>(null);

  useEffect(() => {
    let active = true;
    client
      .overview()
      .then((overview) => {
        if (!active) return;
        setLoaded(overview);
        setFailed(null);
      })
      .catch((error: Error) => {
        if (active) setFailed(error);
      });
    return () => {
      active = false;
    };
  }, [client, attempt]);

  const retry = useCallback(() => {
    setFailed(null);
    setAttempt((n) => n + 1);
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshFailed(null);
    try {
      setLoaded(await client.overview());
    } catch (error) {
      setRefreshFailed(error as Error);
    } finally {
      setRefreshing(false);
    }
  }, [client]);

  const clearRefreshError = useCallback(() => setRefreshFailed(null), []);

  return {
    overview: loaded,
    error: failed,
    retry,
    refresh,
    refreshing,
    refreshError: refreshFailed,
    clearRefreshError,
  };
}

/** One checkout and its status, with the actions the status screen offers. */
export function useAccessPassCheckout(checkoutId: string, client: AccessPassClient = accessPassClient()) {
  const [checkout, setCheckout] = useState<AccessPassCheckout>();
  const [failed, setFailed] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [working, setWorking] = useState(false);
  const [actionError, setActionError] = useState<Error | null>(null);

  useEffect(() => {
    let active = true;
    client
      .checkout(checkoutId)
      .then((result) => {
        if (!active) return;
        setCheckout(result);
        setFailed(null);
      })
      .catch((error: Error) => {
        if (active) setFailed(error);
      });
    return () => {
      active = false;
    };
  }, [client, checkoutId, attempt]);

  const retry = useCallback(() => {
    setFailed(null);
    setAttempt((n) => n + 1);
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      setCheckout(await client.checkout(checkoutId));
    } catch (error) {
      setActionError(error as Error);
    } finally {
      setRefreshing(false);
    }
  }, [client, checkoutId]);

  /** Asks the backend to activate the pass. The backend decides, not the app. */
  const activate = useCallback(async () => {
    setWorking(true);
    setActionError(null);
    try {
      const result = await client.activate(checkoutId);
      setCheckout(result);
      return result;
    } catch (error) {
      setActionError(error as Error);
      return undefined;
    } finally {
      setWorking(false);
    }
  }, [client, checkoutId]);

  const clearActionError = useCallback(() => setActionError(null), []);

  return {
    checkout,
    error: failed,
    retry,
    refresh,
    refreshing,
    activate,
    working,
    actionError,
    clearActionError,
  };
}

/** The participant's purchased pass history. */
export function useAccessPassHistory(client: AccessPassClient = accessPassClient()) {
  const [loaded, setLoaded] = useState<AccessPassHistory>();
  const [failed, setFailed] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState<Error | null>(null);

  useEffect(() => {
    let active = true;
    client
      .history()
      .then((history) => {
        if (!active) return;
        setLoaded(history);
        setFailed(null);
      })
      .catch((error: Error) => {
        if (active) setFailed(error);
      });
    return () => {
      active = false;
    };
  }, [client, attempt]);

  const retry = useCallback(() => {
    setFailed(null);
    setAttempt((n) => n + 1);
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshFailed(null);
    try {
      setLoaded(await client.history());
    } catch (error) {
      setRefreshFailed(error as Error);
    } finally {
      setRefreshing(false);
    }
  }, [client]);

  const clearRefreshError = useCallback(() => setRefreshFailed(null), []);

  return {
    history: loaded?.checkouts,
    error: failed,
    retry,
    refresh,
    refreshing,
    refreshError: refreshFailed,
    clearRefreshError,
  };
}

/** Starts a checkout for an offer. */
export function useStartAccessPassCheckout(client: AccessPassClient = accessPassClient()) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const clearError = useCallback(() => setError(null), []);

  const start = useCallback(
    async (offerId: string) => {
      setWorking(true);
      setError(null);
      try {
        return await client.startCheckout(offerId);
      } catch (cause) {
        setError(cause as Error);
        return undefined;
      } finally {
        setWorking(false);
      }
    },
    [client],
  );

  return useMemo(() => ({ start, working, error, clearError }), [start, working, error, clearError]);
}
