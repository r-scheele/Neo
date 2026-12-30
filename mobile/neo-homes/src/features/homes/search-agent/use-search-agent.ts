/**
 * Neo Homes mobile — search-agent state.
 *
 * One hook owns the generative screen state and dispatches the
 * application-owned actions a card offers. Every action maps to a typed
 * backend call; nothing is executed locally that the backend has not
 * authorised.
 */

import { useCallback, useState, useRef } from "react";

import { searchAgentApi, type BrowseBudgetReplies } from "./api";
import { parseGenerativeAction, isAllowedHomesRoute, type HomesGenerativeCard, type HomesGenerativeCardAction, type HomesGenerativeScreen } from "./card-schema";

export type SearchAgentState = {
  screen?: HomesGenerativeScreen;
  cards: HomesGenerativeCard[];
  loading: boolean;
  refreshing: boolean;
  busy: boolean;
  error?: string;
  notice?: string;
  clarification?: string;
  plannerStatus?: { source: string; status: string; message?: string };
};

export type SearchAgentActions = {
  setScreen: (screen?: HomesGenerativeScreen) => void;
  setCards: (cards: HomesGenerativeCard[]) => void;
  loadSearches: () => Promise<void>;
  loadMatches: () => Promise<void>;
  loadSearch: (searchId: string) => Promise<void>;
  refreshSearches: () => Promise<void>;
  refreshMatches: () => Promise<void>;
  createDraft: () => Promise<void>;
  capture: (text: string, budgetReplies?: BrowseBudgetReplies) => Promise<void>;
  runAction: (action: HomesGenerativeCardAction, payloadOverride?: Record<string, unknown>) => Promise<void>;
  clearError: () => void;
  clearNotice: () => void;
};

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Neo could not complete that just now.";
}

export function useSearchAgent(options: { onNavigate?: (route: string) => void; onExtensionAction?: (action: HomesGenerativeCardAction) => Promise<void> } = {}): SearchAgentState & SearchAgentActions {
  const inFlight = useRef(false);
  const [screen, setScreen] = useState<HomesGenerativeScreen>();
  const [cards, setCards] = useState<HomesGenerativeCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [clarification, setClarification] = useState<string>();
  const [plannerStatus, setPlannerStatus] = useState<{ source: string; status: string; message?: string }>();

  const run = useCallback(async <T,>(task: () => Promise<T>): Promise<T | undefined> => {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      return await task();
    } catch (failure) {
      setError(messageOf(failure));
      return undefined;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, []);

  const loadSearches = useCallback(async () => {
    try {
      const next = await searchAgentApi.listSearches();
      setScreen(next);
      setError(undefined);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadMatches = useCallback(async () => {
    try {
      const next = await searchAgentApi.listMatches();
      setScreen(next);
      setError(undefined);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadSearch = useCallback(async (searchId: string) => {
    try {
      const next = await searchAgentApi.getSearch(searchId);
      setScreen(next);
      setError(undefined);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshSearches = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await searchAgentApi.listSearches();
      setScreen(next);
      setError(undefined);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setRefreshing(false);
    }
  }, []);

  const refreshMatches = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await searchAgentApi.refreshMatches();
      setScreen(next);
      setError(undefined);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setRefreshing(false);
    }
  }, []);

  const createDraft = useCallback(async () => {
    const next = await run(() => searchAgentApi.createDraft());
    if (next) setScreen(next);
  }, [run]);

  const capture = useCallback(
    async (text: string, budgetReplies?: BrowseBudgetReplies) => {
      const criteria = screen?.cards.find(card => card.type === "search_criteria_card");
      const result = await run(() => searchAgentApi.capture(text, criteria?.data.searchId as string | undefined, criteria?.version, budgetReplies));
      if (!result) return;
      setPlannerStatus(result.planner);
      if (result.outcome === "capture_failed") setError(result.planner?.message ?? "Neo could not capture that description. Use the structured controls.");
      setClarification(result.clarification);
      if (result.screen) setScreen(result.screen);
      if (result.outcome === "capture_unavailable") {
        setNotice(result.planner?.message ?? "Natural-language capture is unavailable right now.");
      } else if (result.outcome === "capture_clarification_needed") {
        setNotice(result.clarification);
      } else if (result.outcome === "capture_applied") {
        setNotice("Saved. Check the details below before anything goes live.");
      }
    },
    [run, screen],
  );

  const runAction = useCallback(
    async (action: HomesGenerativeCardAction, payloadOverride?: Record<string, unknown>) => {
      const validated = parseGenerativeAction({ ...action, action: { ...action.action, payload: { ...action.action.payload, ...(payloadOverride ?? {}) } } });
      if (!validated) { setError("Neo could not read that action. Refresh and try again."); return; }
      const envelope = validated.action;
      const payload = envelope.payload;
      const version = typeof payload["expectedVersion"] === "number" ? (payload["expectedVersion"] as number) : envelope.version;

      if (envelope.actionType === "homes.ui.navigate") {
        const route = payload["route"];
        if (isAllowedHomesRoute(route)) options.onNavigate?.(route);
        return;
      }

      if (envelope.actionType === "homes.search.start_new") {
        await createDraft();
        return;
      }

      if (envelope.actionType === "homes.search.set_criteria" && payload["dismissed"] === true) {
        const next = await run(() => searchAgentApi.getSearch(String(payload["searchId"] ?? envelope.subjectId)));
        if (next) setScreen(next);
        return;
      }

      if (envelope.actionType === "homes.search.set_criteria") {
        const searchId = String(payload["searchId"] ?? envelope.subjectId ?? "");
        const next = await run(() => searchAgentApi.setCriteria(searchId, version ?? 0, payload));
        if (next) {
          setScreen(next);
          setNotice("Search details updated.");
        }
        return;
      }

      if (envelope.actionType === "homes.search.set_budget") {
        const searchId = String(payload["searchId"] ?? envelope.subjectId ?? "");
        const next = await run(() => searchAgentApi.setBudget(searchId, version ?? 0, payload));
        if (next) {
          setScreen(next);
          setNotice("Budget updated.");
        }
        return;
      }

      if (envelope.actionType === "homes.search.consent_alerts") {
        const searchId = String(payload["searchId"] ?? envelope.subjectId ?? "");
        const consent = payload["consent"];
        if (typeof consent !== "boolean") return;
        const next = await run(() => searchAgentApi.setAlerts(searchId, version ?? 0, consent, payload["notificationPreference"] === "instant" ? "instant" : "standard"));
        if (next) {
          setScreen(next);
          setNotice(consent ? "Alerts are on for this search." : "Alerts are off for this search.");
        }
        return;
      }

      if (envelope.actionType === "homes.search.stage_action") {
        const searchId = String(payload["searchId"] ?? envelope.subjectId ?? "");
        const target = String(payload["action"] ?? "activate_search");
        const next = await run(() => searchAgentApi.stageAction(searchId, version ?? 0, target));
        if (next) {
          setScreen(next);
          setNotice("Check the review, then confirm.");
        }
        return;
      }

      if (envelope.actionType === "homes.search.confirm_action") {
        const searchId = String(payload["searchId"] ?? envelope.subjectId ?? "");
        const target = String(payload["action"] ?? "activate_search");
        const confirmationId = String(envelope.confirmationId ?? payload["confirmationId"] ?? "");
        const next = await run(() => searchAgentApi.confirmAction(searchId, target, confirmationId));
        if (next?.screen) {
          setScreen(next.screen);
          setNotice(next.matching?.status !== "ready" && next.matching?.message ? next.matching.message : target === "activate_search" ? "Your search is active." : "Your search was updated.");
        }
        return;
      }

      if (envelope.actionType === "homes.match.decline") {
        const matchId = String(payload["matchId"] ?? envelope.subjectId ?? "");
        const result = await run(() => searchAgentApi.declineMatch(matchId));
        if (result) {
          setNotice("Noted. That apartment will not be suggested again.");
          await refreshMatches();
        }
        return;
      }


      if (options.onExtensionAction) await run(() => options.onExtensionAction!(validated));
    },
    [createDraft, options, refreshMatches, run],
  );

  return {
    screen,
    cards,
    loading,
    refreshing,
    busy,
    error,
    notice,
    clarification,
    plannerStatus,
    setScreen,
    setCards,
    loadSearches,
    loadMatches,
    loadSearch,
    refreshSearches,
    refreshMatches,
    createDraft,
    capture,
    runAction,
    clearError: () => setError(undefined),
    clearNotice: () => setNotice(undefined),
  };
}
