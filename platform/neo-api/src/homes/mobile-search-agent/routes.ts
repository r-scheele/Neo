/**
 * Neo Homes mobile — search-agent HTTP routes.
 *
 * The foundation entrypoint registers this handler (see
 * `SHARED_CONTRACT.md` section 2). It answers `/api/homes/search-agent/*`
 * and the `/api/homes/searches/*` alias, always behind the canonical mobile
 * session, and always returns allowlisted generative cards.
 */

import { HOMES_TRAVEL_WAIT_MS, type HomesSearchRefreshResult } from "../homes-search-refresh";
import type { HomesSearchSubscription } from "../homes-searches";
import type { AppDatabase } from "../../shared/db";
import {
  buildSearchListScreen,
  buildSearchScreen,
  buildMatchesScreen,
  createHomesSearchAgent,
  HomesSearchAgentError,
  ownedSearch,
  participantSearches,
  runHomesSearchAgentCommand,
  type HomesSearchAgent,
  type HomesSearchAgentCommand,
} from "./service";
import {
  isHomesGenerativeActionType,
  type HomesGenerativeCard,
  type HomesGenerativeScreen,
  type HomesMobileFeatureHandler,
  type HomesMobileRouteContext,
  type HomesMobileSession,
} from "./types";

const SEARCH_AGENT_PREFIXES = ["/api/homes/search-agent", "/api/homes/searches"] as const;

export type HomesSearchAgentRouteOptions = {
  /** Overrides the planner. The default is the canonical Homes capture. */
  planner?: HomesSearchAgent["planner"];
  refreshMatches?: (input: { db: AppDatabase; session: HomesMobileSession; search: HomesSearchSubscription; answerBy: number }) => Promise<HomesSearchRefreshResult>;
};

export function createHomesSearchAgentHandler(options: HomesSearchAgentRouteOptions = {}): HomesMobileFeatureHandler {
  const agent = createHomesSearchAgent(options.planner ? { planner: options.planner } : {});

  async function refreshMatching(db: AppDatabase, session: HomesMobileSession, searchId?: string) {
    if (!options.refreshMatches) return { status: "unavailable", message: "Matching refresh is unavailable right now. Your saved searches are unchanged." };
    // One time limit for all searches together. A search that is not ready does not hold back the others.
    const answerBy = Date.now() + HOMES_TRAVEL_WAIT_MS;
    let notReady: HomesSearchRefreshResult | undefined;
    try {
      for (const search of await participantSearches(db, session)) {
        if (search.status === "active" && (!searchId || search.id === searchId) && (!search.expiresAt || search.expiresAt > new Date().toISOString())) {
          const result = await options.refreshMatches({ db, session, search, answerBy });
          if (result.status !== "ready") notReady ??= result;
        }
      }
      return notReady ?? { status: "ready" };
    } catch {
      return { status: "error", message: "Matching could not refresh. Your search is saved. Try refreshing matches again." };
    }
  }

  return async (ctx: HomesMobileRouteContext): Promise<boolean> => {
    const prefix = SEARCH_AGENT_PREFIXES.find((candidate) => ctx.pathname === candidate || ctx.pathname.startsWith(`${candidate}/`));
    if (!prefix) return false;

    let session: HomesMobileSession;
    try {
      session = await ctx.requireSession();
    } catch {
      ctx.sendJson(401, { error: "unauthorized", message: "Sign in with your WhatsApp number to use Neo." });
      return true;
    }

    const route = ctx.pathname.slice(prefix.length) || "/";
    const method = ctx.method.toUpperCase();

    try {
      if (method === "GET" && route === "/") {
        const searches = await buildSearchListScreen(ctx.db, session);
        ctx.sendJson(200, { screen: searches });
        return true;
      }

      if (method === "GET" && route === "/bootstrap") {
        const searches = await buildSearchListScreen(ctx.db, session);
        const list = await participantSearches(ctx.db, session);
        const draft = list.find((item) => item.status === "draft");
        const draftScreen = draft ? await buildSearchScreen(ctx.db, session, draft) : undefined;
        ctx.sendJson(200, {
          home: {
            participantId: session.participantId,
            displayName: session.displayName,
            searchesCount: list.length,
            activeCount: list.filter((item) => item.status === "active").length,
          },
          searches,
          ...(draftScreen ? { draft: draftScreen } : {}),
        });
        return true;
      }

      if (method === "POST" && route === "/searches") {
        const result = await runHomesSearchAgentCommand(ctx.db, session, agent, { type: "create_draft" });
        ctx.sendJson(201, { outcome: result.outcome, screen: result.screen });
        return true;
      }

      if (method === "GET" && route === "/searches") {
        ctx.sendJson(200, { screen: await buildSearchListScreen(ctx.db, session) });
        return true;
      }

      const searchMatch = /^\/searches\/([^/]+)(\/[a-z-]+)?$/.exec(route);
      if (searchMatch) {
        const searchId = decodeURIComponent(searchMatch[1] ?? "");
        const action = searchMatch[2] ?? "";
        const search = await ownedSearch(ctx.db, session, searchId);

        if (method === "GET" && action === "") {
          ctx.sendJson(200, { screen: await buildSearchScreen(ctx.db, session, search) });
          return true;
        }
        if (method === "POST" && action === "/criteria") {
          const body = await ctx.readJsonBody<Record<string, unknown>>();
          const result = await runHomesSearchAgentCommand(ctx.db, session, agent, {
            type: "set_criteria",
            searchId: search.id,
            expectedVersion: expectedVersion(body),
            payload: {
              ...(optionalString(body, "apartmentType") !== undefined ? { apartmentType: optionalString(body, "apartmentType") } : {}),
              ...(optionalString(body, "areaLabel") !== undefined ? { areaLabel: optionalString(body, "areaLabel") } : {}),
              ...(optionalString(body, "moveInStart") !== undefined ? { moveInStart: optionalString(body, "moveInStart") } : {}),
              ...(optionalString(body, "moveInEnd") !== undefined ? { moveInEnd: optionalString(body, "moveInEnd") } : {}),
              ...(optionalString(body, "hardRequirements") !== undefined ? { hardRequirements: optionalString(body, "hardRequirements") } : {}),
              ...(optionalString(body, "preferences") !== undefined ? { preferences: optionalString(body, "preferences") } : {}),
            },
          });
          ctx.sendJson(200, { outcome: result.outcome, screen: result.screen });
          return true;
        }
        if (method === "POST" && action === "/budget") {
          const body = await ctx.readJsonBody<Record<string, unknown>>();
          const result = await runHomesSearchAgentCommand(ctx.db, session, agent, {
            type: "set_budget",
            searchId: search.id,
            expectedVersion: expectedVersion(body),
            payload: {
              ...(body.allowIncompleteCosts !== undefined ? { allowIncompleteCosts: requiredBoolean(body, "allowIncompleteCosts") } : {}),
              ...(optionalInteger(body, "maxRentMinorUnits") !== undefined ? { maxRentMinorUnits: optionalInteger(body, "maxRentMinorUnits") } : {}),
              ...(optionalEnum(body, "maxRentPeriod", ["monthly", "annual"]) !== undefined ? { maxRentPeriod: optionalEnum(body, "maxRentPeriod", ["monthly", "annual"]) as "monthly" | "annual" } : {}),
              ...(optionalInteger(body, "maxUpfrontMinorUnits") !== undefined ? { maxUpfrontMinorUnits: optionalInteger(body, "maxUpfrontMinorUnits") } : {}),
              ...(optionalEnum(body, "feeTreatment", ["rent_only", "rent_plus_disclosed_fees"]) !== undefined ? { feeTreatment: optionalEnum(body, "feeTreatment", ["rent_only", "rent_plus_disclosed_fees"]) as "rent_only" | "rent_plus_disclosed_fees" } : {}),
            },
          });
          ctx.sendJson(200, { outcome: result.outcome, screen: result.screen });
          return true;
        }
        if (method === "POST" && action === "/alerts") {
          const body = await ctx.readJsonBody<Record<string, unknown>>();
          const result = await runHomesSearchAgentCommand(ctx.db, session, agent, {
            type: "consent_alerts",
            searchId: search.id,
            expectedVersion: expectedVersion(body),
            payload: {
              consent: requiredBoolean(body, "consent"),
              ...(optionalEnum(body, "notificationPreference", ["standard", "instant"]) !== undefined ? { notificationPreference: optionalEnum(body, "notificationPreference", ["standard", "instant"]) as "standard" | "instant" } : {}),
            },
          });
          ctx.sendJson(200, { outcome: result.outcome, screen: result.screen });
          return true;
        }
        if (method === "POST" && action === "/actions") {
          const body = await ctx.readJsonBody<Record<string, unknown>>();
          const action2 = requiredEnum(body, "action", ["stage", "confirm"]);
          const command: HomesSearchAgentCommand = action2 === "confirm"
            ? { type: "confirm_action", searchId: search.id, action: requiredEnum(body, "target", ["activate_search", "pause_search", "resume_search", "delete_search", "complete_search"]) as never, confirmationId: requiredString(body, "confirmationId") }
            : { type: "stage_action", searchId: search.id, expectedVersion: expectedVersion(body), action: requiredEnum(body, "target", ["activate_search", "pause_search", "resume_search", "delete_search", "complete_search"]) as never };
          const result = await runHomesSearchAgentCommand(ctx.db, session, agent, command, { urgencyAccessEnabled: ctx.env.HOMES_URGENCY_ACCESS_ENABLED });
          const matching = action2 === "confirm" && ["activate_search", "resume_search"].includes(String(body.target)) ? await refreshMatching(ctx.db, session, search.id) : undefined;
          ctx.sendJson(200, { outcome: result.outcome, screen: result.screen, ...(matching ? { matching } : {}) });
          return true;
        }
      }

      if (method === "POST" && route === "/capture") {
        const body = await ctx.readJsonBody<Record<string, unknown>>();
        const text = requiredString(body, "text");
        if (text.length > 600) {
          ctx.sendJson(422, { error: "capture_too_long", message: "Keep the description under 600 characters." });
          return true;
        }
        const budgetConfirmation = optionalString(body, "budgetConfirmation");
        const budgetAnswer = optionalString(body, "budgetAnswer");
        const budgetMeaning = optionalString(body, "budgetMeaning");
        if ([budgetConfirmation, budgetAnswer, budgetMeaning].some(reply => (reply?.length ?? 0) > 600)) {
          ctx.sendJson(422, { error: "capture_too_long", message: "Keep the budget reply under 600 characters." });
          return true;
        }
        const searchId = optionalString(body, "searchId");
        const result = await runHomesSearchAgentCommand(ctx.db, session, agent, {
          type: "capture_text", text,
          ...(budgetConfirmation || budgetAnswer || budgetMeaning ? { budgetReplies: { budgetConfirmation, budgetAnswer, budgetMeaning } } : {}),
          ...(searchId ? { searchId, expectedVersion: expectedVersion(body) } : {}),
        });
        ctx.sendJson(200, {
          outcome: result.outcome,
          ...(result.screen ? { screen: result.screen } : {}),
          ...(result.planner ? { planner: result.planner } : {}),
          ...(result.clarification ? { clarification: result.clarification } : {}),
        });
        return true;
      }

      if (method === "POST" && route === "/matches/refresh") {
        const matching = await refreshMatching(ctx.db, session);
        const screen = await buildMatchesScreen(ctx.db, session);
        ctx.sendJson(200, { screen: { ...screen, ...(matching.status !== "ready" ? { state: matching.status === "error" ? "error" : "unavailable", stateMessage: matching.message } : {}) }, matching });
        return true;
      }

      if (method === "GET" && route === "/matches") {
        ctx.sendJson(200, { screen: await buildMatchesScreen(ctx.db, session) });
        return true;
      }

      const matchMatch = /^\/matches\/([^/]+)\/(decline)$/.exec(route);
      if (matchMatch) {
        const matchId = decodeURIComponent(matchMatch[1] ?? "");
        const kind = matchMatch[2] ?? "";
        if (method === "POST" && kind === "decline") {
          const result = await runHomesSearchAgentCommand(ctx.db, session, agent, { type: "decline_match", matchId });
          ctx.sendJson(200, { outcome: result.outcome, cards: result.cards ?? [] });
          return true;
        }

      }

      ctx.sendJson(404, { error: "not_found", message: "That Neo request is not available." });
      return true;
    } catch (error) {
      if (error instanceof HomesSearchAgentError) {
        ctx.sendJson(error.status, { error: error.code, message: error.message });
        return true;
      }
      const message = error instanceof Error ? error.message : "The request could not be completed.";
      const conflict = /changed|stale|expired|no longer|not available|already/i.test(message);
      ctx.sendJson(conflict ? 409 : 400, { error: conflict ? "conflict" : "invalid_request", message });
      return true;
    }
  };
}

export function isHomesSearchAgentAction(value: unknown): boolean {
  return isHomesGenerativeActionType(value);
}

export function homesSearchAgentScreenCards(screen: HomesGenerativeScreen | undefined): HomesGenerativeCard[] {
  return screen?.cards ?? [];
}

export type { AppDatabase };

/* ------------------------------------------------------------------ */
/* Payload validation                                                  */
/* ------------------------------------------------------------------ */

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} is required.`);
  if (value.length > 1000) throw new Error(`${key} is too long.`);
  return value.trim();
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > 1000) throw new Error(`${key} is too long.`);
  return trimmed === "" ? undefined : trimmed;
}

function requiredBoolean(body: Record<string, unknown>, key: string): boolean {
  const value = body[key];
  if (typeof value !== "boolean") throw new Error(`${key} must be true or false.`);
  return value;
}

function optionalInteger(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER / 12) throw new Error(`${key} must be a positive whole number.`);
  return value;
}

function optionalEnum<T extends string>(body: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new Error(`${key} must be one of ${allowed.join(", ")}.`);
  return value as T;
}

function requiredEnum<T extends string>(body: Record<string, unknown>, key: string, allowed: readonly T[]): T {
  const value = optionalEnum(body, key, allowed);
  if (value === undefined) throw new Error(`${key} is required.`);
  return value;
}

function expectedVersion(body: Record<string, unknown>): number {
  const value = body["expectedVersion"];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("expectedVersion must be a positive whole number.");
  return value;
}
