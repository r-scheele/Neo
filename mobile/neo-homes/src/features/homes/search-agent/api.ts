/**
 * Neo Homes mobile — search-agent API client.
 *
 * Every call goes through the app's shared transport (`@/lib/local-api`), so
 * the bearer token and the canonical backend routing stay in one place. The
 * responses are validated against the generative card schema before the app
 * renders anything.
 */

import { apiJson } from "@/lib/local-api";

import { parseGenerativeCard, parseGenerativeScreen, type HomesGenerativeCard, type HomesGenerativeScreen } from "./card-schema";

const BASE = "/api/homes/search-agent";

export type SearchAgentResponse = {
  outcome?: string;
  screen?: HomesGenerativeScreen;
  cards?: HomesGenerativeCard[];
  clarification?: string;
  matching?: { status: string; message?: string };
  planner?: { source: string; status: string; message?: string };
  home?: { participantId: string; displayName: string | null; searchesCount: number; activeCount: number };
  searches?: HomesGenerativeScreen;
  draft?: HomesGenerativeScreen;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return apiJson<T>(`${BASE}${path}`, init);
}

function screenOf(payload: SearchAgentResponse): HomesGenerativeScreen | undefined {
  const screen = parseGenerativeScreen(payload.screen);
  if (!screen) throw new Error("Neo returned an invalid screen. Try again.");
  return screen;
}

function cardsOf(payload: SearchAgentResponse): HomesGenerativeCard[] {
  return (payload.cards ?? []).map((card) => parseGenerativeCard(card)).filter((card): card is HomesGenerativeCard => !!card);
}

export type BrowseBudgetReplies = { budgetConfirmation?: string; budgetAnswer?: string; budgetMeaning?: string };

export const searchAgentApi = {
  async bootstrap(): Promise<SearchAgentResponse> {
    const payload = await request<SearchAgentResponse>("/bootstrap");
    const searches = payload.searches ? screenOf({screen: payload.searches}) : undefined;
    const draft = payload.draft ? screenOf({screen: payload.draft}) : undefined;
    return { ...payload, searches, draft };
  },

  async listSearches(): Promise<HomesGenerativeScreen | undefined> {
    const payload = await request<SearchAgentResponse>("/searches");
    return screenOf(payload);
  },

  async createDraft(): Promise<HomesGenerativeScreen | undefined> {
    const payload = await request<SearchAgentResponse>("/searches", { method: "POST" });
    return screenOf(payload);
  },

  async getSearch(searchId: string): Promise<HomesGenerativeScreen | undefined> {
    const payload = await request<SearchAgentResponse>(`/searches/${encodeURIComponent(searchId)}`);
    return screenOf(payload);
  },

  async setCriteria(searchId: string, expectedVersion: number, criteria: Record<string, unknown>): Promise<HomesGenerativeScreen | undefined> {
    const payload = await request<SearchAgentResponse>(`/searches/${encodeURIComponent(searchId)}/criteria`, {
      method: "POST",
      body: JSON.stringify({ expectedVersion, ...criteria }),
    });
    return screenOf(payload);
  },

  async setBudget(searchId: string, expectedVersion: number, budget: Record<string, unknown>): Promise<HomesGenerativeScreen | undefined> {
    const payload = await request<SearchAgentResponse>(`/searches/${encodeURIComponent(searchId)}/budget`, {
      method: "POST",
      body: JSON.stringify({ expectedVersion, ...budget }),
    });
    return screenOf(payload);
  },

  async setAlerts(searchId: string, expectedVersion: number, consent: boolean, preference: "standard" | "instant" = "standard"): Promise<HomesGenerativeScreen | undefined> {
    const payload = await request<SearchAgentResponse>(`/searches/${encodeURIComponent(searchId)}/alerts`, {
      method: "POST",
      body: JSON.stringify({ expectedVersion, consent, notificationPreference: preference }),
    });
    return screenOf(payload);
  },

  async stageAction(searchId: string, expectedVersion: number, target: string): Promise<HomesGenerativeScreen | undefined> {
    const payload = await request<SearchAgentResponse>(`/searches/${encodeURIComponent(searchId)}/actions`, {
      method: "POST",
      body: JSON.stringify({ action: "stage", target, expectedVersion }),
    });
    return screenOf(payload);
  },

  async confirmAction(searchId: string, target: string, confirmationId: string): Promise<SearchAgentResponse> {
    const payload = await request<SearchAgentResponse>(`/searches/${encodeURIComponent(searchId)}/actions`, {
      method: "POST",
      body: JSON.stringify({ action: "confirm", target, confirmationId }),
    });
    return { ...payload, screen: screenOf(payload) };
  },

  async capture(text: string, searchId?: string, expectedVersion?: number, budgetReplies?: BrowseBudgetReplies): Promise<SearchAgentResponse> {
    const payload = await request<SearchAgentResponse>("/capture", { method: "POST", body: JSON.stringify({ text, searchId, expectedVersion, ...budgetReplies }) });
    return { ...payload, screen: payload.screen ? screenOf(payload) : undefined, cards: cardsOf(payload) };
  },

  async listMatches(): Promise<HomesGenerativeScreen | undefined> {
    const payload = await request<SearchAgentResponse>("/matches");
    return screenOf(payload);
  },

  async refreshMatches(): Promise<HomesGenerativeScreen | undefined> {
    return screenOf(await request<SearchAgentResponse>("/matches/refresh", { method: "POST" }));
  },

  async declineMatch(matchId: string): Promise<SearchAgentResponse> {
    return request<SearchAgentResponse>(`/matches/${encodeURIComponent(matchId)}/decline`, { method: "POST" });
  },
};
