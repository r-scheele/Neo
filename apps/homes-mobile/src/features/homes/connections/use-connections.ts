import { useCallback, useEffect, useState } from "react";
import { useFocusEffect } from "expo-router";

import {
  confirmConsent,
  confirmInterest,
  declineConsent,
  listConnections,
  listInterestedPeople,
  listInterestRequests,
  reviewConsent,
  reviewInterest,
  withdrawInterest,
  type HomesConnectionsApiError,
} from "./api";
import { isExpiredReview } from "./types";
import type {
  HomesConnection,
  HomesConnectionCard,
  HomesConnectionConsent,
  HomesConnectionReview,
  HomesInterestedPerson,
  HomesInterestRequest,
} from "./types";

/**
 * The data hooks for the Homes interest screens.
 *
 * Each one keeps its state keyed by what it asked for, reports loading, error
 * and empty states, and keeps a failed refresh from wiping what is on screen.
 */

export type ConnectionsOverview = {
  requests: HomesInterestRequest[];
  people: HomesInterestedPerson[];
  connections: HomesConnection[];
};

export function useConnectionsOverview() {
  const [overview, setOverview] = useState<ConnectionsOverview>();
  const [error, setError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<Error | null>(null);

  const load = useCallback(async () => {
    const [requests, people, connections] = await Promise.all([listInterestRequests(), listInterestedPeople(), listConnections()]);
    return { requests: requests.requests, people: people.people, connections: connections.connections } satisfies ConnectionsOverview;
  }, []);

  useFocusEffect(useCallback(() => {
    if (attempt) setError(null);
    let active = true;
    (async () => {
      try {
        const next = await load();
        if (active) {
          setOverview(next);
          setError(null);
        }
      } catch (cause) {
        if (active) setError(cause as Error);
      }
    })();
    return () => {
      active = false;
    };
  }, [load, attempt]));

  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      setOverview(await load());
    } catch (cause) {
      setRefreshError(cause as Error);
    } finally {
      setRefreshing(false);
    }
  }, [load]);

  return {
    overview,
    loading: !overview && !error,
    error,
    retry,
    refresh,
    refreshing,
    refreshError,
    clearRefreshError: useCallback(() => setRefreshError(null), []),
  };
}

type ReviewState = { key: string; review?: HomesConnectionReview; card?: HomesConnectionCard | null; error?: Error };

export function useInterestReview(matchId: string | undefined) {
  const [state, setState] = useState<ReviewState>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<Error | null>(null);

  useEffect(() => {
    if (!matchId) return;
    let active = true;
    (async () => {
      try {
        const next = await reviewInterest(matchId);
        if (active) setState({ key: matchId, review: next.review, card: next.card });
      } catch (cause) {
        if (active) setState({ key: matchId, error: cause as Error });
      }
    })();
    return () => {
      active = false;
    };
  }, [matchId, attempt]);

  const current = state && state.key === matchId ? state : undefined;
  const review = current?.review;

  const send = useCallback(async () => {
    if (!review?.token) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await confirmInterest(review.token);
      setState({ key: matchId ?? "", review: next.review, card: next.card });
    } catch (cause) {
      setActionError(cause as Error);
    } finally {
      setBusy(false);
    }
  }, [review, matchId]);

  const withdraw = useCallback(async () => {
    if (!review?.interestId) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await withdrawInterest(review.interestId);
      setState({ key: matchId ?? "", review: next.review, card: next.card });
    } catch (cause) {
      setActionError(cause as Error);
    } finally {
      setBusy(false);
    }
  }, [review, matchId]);

  const retry = useCallback(() => {
    setActionError(null);
    setState(undefined);
    setAttempt((n) => n + 1);
  }, []);

  return {
    review,
    card: current?.card ?? null,
    loading: !!matchId && !current,
    error: current?.error ?? null,
    busy,
    actionError,
    expired: isExpiredReview(actionError),
    retry,
    send,
    withdraw,
    clearActionError: useCallback(() => setActionError(null), []),
  };
}

type ConsentState = { key: string; consent?: HomesConnectionConsent; card?: HomesConnectionCard | null; error?: Error };

export function useListerConsent(interestId: string | undefined) {
  const [state, setState] = useState<ConsentState>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<Error | null>(null);

  useEffect(() => {
    if (!interestId) return;
    let active = true;
    (async () => {
      try {
        const next = await reviewConsent(interestId);
        if (active) setState({ key: interestId, consent: next.consent, card: next.card });
      } catch (cause) {
        if (active) setState({ key: interestId, error: cause as Error });
      }
    })();
    return () => {
      active = false;
    };
  }, [interestId, attempt]);

  const current = state && state.key === interestId ? state : undefined;
  const consent = current?.consent;

  const approve = useCallback(async () => {
    if (!consent?.token) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await confirmConsent(consent.token);
      setState({ key: interestId ?? "", consent: next.consent, card: current?.card ?? null });
    } catch (cause) {
      setActionError(cause as Error);
    } finally {
      setBusy(false);
    }
  }, [consent, interestId, current]);

  const decline = useCallback(async () => {
    if (!consent?.interestId) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = await declineConsent(consent.interestId);
      setState({ key: interestId ?? "", consent: next.consent, card: current?.card ?? null });
    } catch (cause) {
      setActionError(cause as Error);
    } finally {
      setBusy(false);
    }
  }, [consent, interestId, current]);

  const retry = useCallback(() => {
    setActionError(null);
    setState(undefined);
    setAttempt((n) => n + 1);
  }, []);

  return {
    consent,
    card: current?.card ?? null,
    loading: !!interestId && !current,
    error: current?.error ?? null,
    busy,
    actionError,
    expired: isExpiredReview(actionError),
    retry,
    approve,
    decline,
    clearActionError: useCallback(() => setActionError(null), []),
  };
}

/** True when the failure means the person has to sign in again. */
export function needsSignIn(error: Error | null): boolean {
  return error instanceof Error && (error as HomesConnectionsApiError).status === 401;
}
