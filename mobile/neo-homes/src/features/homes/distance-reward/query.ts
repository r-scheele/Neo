import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { useLocalAuth } from "@/lib/auth/local-session";
import { loadHomesWorkplaceComparisons } from "./client";
import type { HomesWorkplaceComparison } from "./contracts";

export function useHomesWorkplaceComparisons(matchId?: string, sort = "default") {
  const { session } = useLocalAuth();
  const [attempt, setAttempt] = useState(0);
  const key = `${session?.sessionId ?? "guest"}:${matchId ?? "all"}:${sort}:${attempt}`;
  const [state, setState] = useState<{ key: string; comparisons: HomesWorkplaceComparison[]; loading: boolean; failure: string | null }>({ key, comparisons: [], loading: true, failure: null });
  useFocusEffect(useCallback(() => {
    let current = true;
    setState({ key, comparisons: [], loading: true, failure: null });
    void loadHomesWorkplaceComparisons(matchId, sort)
      .then(({ comparisons }) => { if (current) setState({ key, comparisons, loading: false, failure: null }); })
      .catch((error: Error) => { if (current) setState({ key, comparisons: [], loading: false, failure: error.message }); });
    return () => { current = false; };
  }, [key, matchId, sort]));
  return { ...(state.key === key ? state : { key, comparisons: [], loading: true, failure: null }), refresh: () => setAttempt((value) => value + 1) };
}
