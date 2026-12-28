import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { AppDatabase } from "../../shared/db";
import { connectionListingSummary, connectionsOverview, listInterestedPeople, listIntroducedConnections, listSeekerInterestRequests, loadConnectionRequest, maskedParticipantLabel } from "./projections";
import {
  confirmHomesMobileInterest,
  confirmHomesMobileListerConsent,
  declineHomesMobileIntroduction,
  stageHomesMobileInterest,
  stageHomesMobileListerConsent,
  withdrawHomesMobileInterest,
} from "./service";
import { connectionStatusCard, interestConfirmCard, mutualConsentCard } from "./cards";
import { HomesConnectionsError, type HomesConnectionsScope } from "./types";

/**
 * HTTP surface for the mobile interest lane.
 *
 * The shared foundation owns the HTTP entry point, the session middleware and
 * the OpenAPI registration. This module exports a handler that fits the
 * documented feature handler shape, so the foundation can register it without
 * changing anything else.
 */

/** The part of the shared session this lane needs. */
export type HomesMobileSessionLike = {
  sessionId?: string;
  tenantId?: string;
  participantId: string;
  canonicalPhone?: string;
  conversationIdentity?: string;
  displayName?: string | null;
  isStaff?: boolean;
  staffRole?: string | null;
};

/** The documented feature route context. */
export type HomesMobileConnectionsContext = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  method: string;
  pathname: string;
  db: AppDatabase;
  config?: unknown;
  requireSession: () => Promise<HomesMobileSessionLike>;
  readJsonBody: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (status: number, payload: unknown) => void;
};

/** The route table, so the foundation can register the paths it owns. */
export const HOMES_MOBILE_CONNECTIONS_ROUTES = {
  prefix: "/api/homes/connections",
  additionalPrefixes: ["/api/homes/interests", "/api/homes/introductions"],
  paths: {
    session: "GET /api/homes/connections/session",
    overview: "GET /api/homes/connections/overview",
    listRequests: "GET /api/homes/connections/interests",
    listInterestedPeople: "GET /api/homes/connections/requests",
    listConnections: "GET /api/homes/connections/connections",
    reviewInterest: "POST /api/homes/connections/interests/review",
    confirmInterest: "POST /api/homes/connections/interests/confirm",
    withdrawInterest: "POST /api/homes/connections/interests/withdraw",
    reviewConsent: "POST /api/homes/connections/consents/review",
    confirmConsent: "POST /api/homes/connections/consents/confirm",
    declineConsent: "POST /api/homes/connections/consents/decline",
  },
} as const;

type ResolvedRoute =
  | { kind: "session" }
  | { kind: "overview" }
  | { kind: "list_requests" }
  | { kind: "list_people" }
  | { kind: "list_connections" }
  | { kind: "review_interest" }
  | { kind: "confirm_interest" }
  | { kind: "withdraw_interest" }
  | { kind: "review_consent" }
  | { kind: "confirm_consent" }
  | { kind: "decline_consent" };

/**
 * Handles one request. Returns false when the path belongs to another lane,
 * so the foundation's router can carry on.
 */
export async function handleHomesMobileConnectionsRoute(ctx: HomesMobileConnectionsContext): Promise<boolean> {
  const route = resolveRoute(ctx.method, ctx.pathname);
  if (!route) return false;
  let session: HomesMobileSessionLike;
  try {
    session = await ctx.requireSession();
  } catch {
    ctx.sendJson(401, { error: "unauthorized", message: "Sign in with your WhatsApp number to use Homes." });
    return true;
  }
  const scope: HomesConnectionsScope = {
    tenantId: session.tenantId ?? "neo-homes",
    authorizedStaff: session.isStaff === true && ["super_admin", "ops_admin", "support_admin"].includes(session.staffRole ?? ""),
    participantId: session.participantId,
    conversationIdentity: session.conversationIdentity ?? `whatsapp:${session.canonicalPhone ?? session.participantId}`,
    displayName: session.displayName ?? null,
  };
  try {
    await runRoute(ctx, route, scope, session);
  } catch (error) {
    if (error instanceof HomesConnectionsError) {
      ctx.sendJson(statusForCode(error.code), { error: error.code, message: error.message });
      return true;
    }
    ctx.sendJson(500, { error: "internal_error", message: "This request could not be completed. Try again." });
  }
  return true;
}

async function runRoute(
  ctx: HomesMobileConnectionsContext,
  route: ResolvedRoute,
  scope: HomesConnectionsScope,
  session: HomesMobileSessionLike,
): Promise<void> {
  switch (route.kind) {
    case "session": {
      ctx.sendJson(200, {
        participantId: scope.participantId,
        displayName: scope.displayName,
        tenantId: scope.tenantId,
        conversationIdentity: scope.conversationIdentity,
        canonicalPhone: session.canonicalPhone ?? null,
      });
      return;
    }
    case "overview":
      ctx.sendJson(200, await connectionsOverview(ctx.db, scope));
      return;
    case "list_requests": {
      const requests = await listSeekerInterestRequests(ctx.db, scope);
      const cards = [];
      for (const request of requests) {
        cards.push(
          connectionStatusCard({
            interestId: request.interestId,
            matchId: request.matchId,
            listing: request.listing,
            status: request.status,
            listerConsent: request.listerConsent,
            otherParty: null,
            nextStep: request.nextStep,
            updatedAt: request.updatedAt,
            idempotencyKey: `homes-connection-status:${request.interestId}`,
          }),
        );
      }
      ctx.sendJson(200, { requests, cards });
      return;
    }
    case "list_people": {
      const people = await listInterestedPeople(ctx.db, scope);
      const cards = [];
      for (const person of people) {
        cards.push(
          mutualConsentCard({
            interestId: person.interestId,
            matchId: person.matchId,
            listing: person.listing,
            seekerLabel: person.seeker.label,
            status: person.status,
            reviewExpiresAt: null,
            token: null,
            idempotencyKey: `homes-consent:${person.interestId}`,
          }),
        );
      }
      ctx.sendJson(200, { people, cards });
      return;
    }
    case "list_connections": {
      const connections = await listIntroducedConnections(ctx.db, scope);
      ctx.sendJson(200, {
        connections: connections.map((connection) => ({
          introductionId: connection.introductionId,
          matchId: connection.matchId,
          interestId: connection.interestId,
          viewerParty: connection.viewerParty,
          listing: connection.listing,
          otherParty: connection.otherPartyPhone ? { name: null, phone: connection.otherPartyPhone } : null,
          contact: connection.contact,
          introducedAt: connection.introducedAt,
        })),
      });
      return;
    }
    case "review_interest": {
      const body = await readActionBody(ctx, "matchId");
      const review = await stageHomesMobileInterest(ctx.db, scope, { matchId: String(body.matchId ?? "") });
      const request = await loadConnectionRequest(ctx.db, scope.tenantId, review.interestId);
      const listing = request ? await connectionListingSummary(ctx.db, scope, request) : null;
      const card = listing && review.token
        ? interestConfirmCard({
            interestId: review.interestId,
            matchId: review.matchId,
            listing,
            status: review.status,
            reviewExpiresAt: review.reviewExpiresAt ?? new Date().toISOString(),
            token: review.token,
            idempotencyKey: `homes-interest-confirm:${review.interestId}`,
          })
        : listing ? connectionStatusCard({ interestId: review.interestId, matchId: review.matchId, listing,
            status: review.status, listerConsent: review.listerConsent, otherParty: null, nextStep: review.summary,
            updatedAt: request?.interest_updated_at ?? new Date().toISOString(), idempotencyKey: `homes-status:${review.interestId}` }) : null;
      ctx.sendJson(200, { review, listing, card });
      return;
    }
    case "confirm_interest": {
      const body = await readActionBody(ctx, "token");
      const requestId = requestIdOf(body);
      const review = await confirmHomesMobileInterest(ctx.db, scope, { token: String(body.token ?? ""), requestId });
      const request = await loadConnectionRequest(ctx.db, scope.tenantId, review.interestId);
      const listing = request ? await connectionListingSummary(ctx.db, scope, request) : null;
      ctx.sendJson(200, {
        review,
        listing,
        card: listing
          ? connectionStatusCard({
              interestId: review.interestId,
              matchId: review.matchId,
              listing,
              status: review.status,
              listerConsent: review.listerConsent,
              otherParty: null,
              nextStep: review.summary,
              updatedAt: new Date().toISOString(),
              idempotencyKey: `homes-connection-status:${review.interestId}`,
            })
          : null,
      });
      return;
    }
    case "withdraw_interest": {
      const body = await readActionBody(ctx, "interestId");
      const requestId = requestIdOf(body);
      const review = await withdrawHomesMobileInterest(ctx.db, scope, { interestId: String(body.interestId ?? ""), requestId });
      const request = await loadConnectionRequest(ctx.db, scope.tenantId, review.interestId);
      const listing = request ? await connectionListingSummary(ctx.db, scope, request) : null;
      ctx.sendJson(200, {
        review,
        listing,
        card: listing
          ? connectionStatusCard({
              interestId: review.interestId,
              matchId: review.matchId,
              listing,
              status: review.status,
              listerConsent: review.listerConsent,
              otherParty: null,
              nextStep: review.summary,
              updatedAt: new Date().toISOString(),
              idempotencyKey: `homes-connection-status:${review.interestId}`,
            })
          : null,
      });
      return;
    }
    case "review_consent": {
      const body = await readActionBody(ctx, "interestId");
      const consent = await stageHomesMobileListerConsent(ctx.db, scope, { interestId: String(body.interestId ?? "") });
      const request = await loadConnectionRequest(ctx.db, scope.tenantId, consent.interestId);
      const listing = request ? await connectionListingSummary(ctx.db, scope, request) : null;
      const card = listing
        ? mutualConsentCard({
            interestId: consent.interestId,
            matchId: consent.matchId,
            listing,
            seekerLabel: request ? maskedParticipantLabel(request.seeker_participant_id) : "Searcher",
            status: consent.status,
            reviewExpiresAt: consent.reviewExpiresAt,
            token: consent.token,
            idempotencyKey: `homes-consent:${consent.interestId}`,
          })
        : null;
      ctx.sendJson(200, { consent, listing, card });
      return;
    }
    case "confirm_consent": {
      const body = await readActionBody(ctx, "token");
      const requestId = requestIdOf(body);
      const consent = await confirmHomesMobileListerConsent(ctx.db, scope, { token: String(body.token ?? ""), requestId });
      const request = await loadConnectionRequest(ctx.db, scope.tenantId, consent.interestId);
      const listing = request ? await connectionListingSummary(ctx.db, scope, request) : null;
      ctx.sendJson(200, { consent, listing });
      return;
    }
    case "decline_consent": {
      const body = await readActionBody(ctx, "interestId");
      const requestId = requestIdOf(body);
      const consent = await declineHomesMobileIntroduction(ctx.db, scope, { interestId: String(body.interestId ?? ""), requestId });
      ctx.sendJson(200, { consent });
      return;
    }
  }
}

async function readActionBody(ctx: HomesMobileConnectionsContext, required: "matchId" | "interestId" | "token"): Promise<{ matchId?: string; interestId?: string; token?: string; requestId?: string; idempotencyKey?: string }> {
  let value: unknown;
  try { value = await ctx.readJsonBody(); } catch { throw new HomesConnectionsError("invalid_request", "Send a valid request."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HomesConnectionsError("invalid_request", "Send a valid request.");
  const body = value as Record<string, unknown>;
  for (const key of ["matchId", "interestId", "token", "requestId", "idempotencyKey"]) {
    if (body[key] !== undefined && (typeof body[key] !== "string" || !(body[key] as string).trim() || (body[key] as string).length > 500)) {
      throw new HomesConnectionsError("invalid_request", "Send a valid request.");
    }
  }
  if (!body[required]) throw new HomesConnectionsError("invalid_request", "This request is missing its record or review token.");
  return body;
}

function requestIdOf(body: { requestId?: string; idempotencyKey?: string }): string {
  const value = body.requestId ?? body.idempotencyKey;
  return value && value.trim() ? value.trim() : randomUUID();
}

function statusForCode(code: string): number {
  switch (code) {
    case "invalid_request":
      return 400;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
    case "already_introduced":
      return 409;
    case "expired":
      return 410;
    default:
      return 422;
  }
}

/** Maps a path onto one of this lane's actions. */
function resolveRoute(method: string, pathname: string): ResolvedRoute | undefined {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  const prefixes = [HOMES_MOBILE_CONNECTIONS_ROUTES.prefix, ...HOMES_MOBILE_CONNECTIONS_ROUTES.additionalPrefixes];
  const prefix = prefixes.find((candidate) => normalized === candidate || normalized.startsWith(`${candidate}/`));
  if (!prefix) return undefined;
  const rest = normalized.slice(prefix.length).replace(/^\//, "");
  if (prefix === "/api/homes/interests") {
    if (method === "GET" && rest === "") return { kind: "list_requests" };
    if (method === "POST" && rest === "review") return { kind: "review_interest" };
    if (method === "POST" && rest === "confirm") return { kind: "confirm_interest" };
    if (method === "POST" && rest === "withdraw") return { kind: "withdraw_interest" };
    return undefined;
  }
  if (prefix === "/api/homes/introductions") {
    if (method === "GET" && (rest === "" || rest === "connections")) return { kind: "list_connections" };
    if (method === "POST" && rest === "consents/review") return { kind: "review_consent" };
    if (method === "POST" && rest === "consents/confirm") return { kind: "confirm_consent" };
    if (method === "POST" && rest === "consents/decline") return { kind: "decline_consent" };
    return undefined;
  }
  if (method === "GET" && rest === "overview") return { kind: "overview" };
  if (method === "GET" && rest === "session") return { kind: "session" };
  if (method === "GET" && (rest === "" || rest === "interests")) return { kind: "list_requests" };
  if (method === "GET" && rest === "requests") return { kind: "list_people" };
  if (method === "GET" && rest === "connections") return { kind: "list_connections" };
  if (method === "POST" && rest === "interests/review") return { kind: "review_interest" };
  if (method === "POST" && rest === "interests/confirm") return { kind: "confirm_interest" };
  if (method === "POST" && rest === "interests/withdraw") return { kind: "withdraw_interest" };
  if (method === "POST" && rest === "consents/review") return { kind: "review_consent" };
  if (method === "POST" && rest === "consents/confirm") return { kind: "confirm_consent" };
  if (method === "POST" && rest === "consents/decline") return { kind: "decline_consent" };
  return undefined;
}
