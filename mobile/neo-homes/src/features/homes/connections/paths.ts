/**
 * The paths and payloads of the Homes interest lane.
 *
 * They live on their own so the request shape can be checked without a
 * server, and so the client and the backend cannot drift apart silently.
 */

import type { HomesConnection } from "./types";

export const HOMES_CONNECTIONS_BASE = "/api/homes/connections";

export function connectionDetailPath(connection: Pick<HomesConnection, "viewerParty" | "matchId" | "interestId">): string {
  return connection.viewerParty === "seeker"
    ? `/homes/connections/interest/${encodeURIComponent(connection.matchId)}`
    : `/homes/connections/request/${encodeURIComponent(connection.interestId)}`;
}

export type HomesConnectionPath =
  | `${typeof HOMES_CONNECTIONS_BASE}/overview`
  | `${typeof HOMES_CONNECTIONS_BASE}/interests`
  | `${typeof HOMES_CONNECTIONS_BASE}/requests`
  | `${typeof HOMES_CONNECTIONS_BASE}/connections`
  | `${typeof HOMES_CONNECTIONS_BASE}/interests/review`
  | `${typeof HOMES_CONNECTIONS_BASE}/interests/confirm`
  | `${typeof HOMES_CONNECTIONS_BASE}/interests/withdraw`
  | `${typeof HOMES_CONNECTIONS_BASE}/consents/review`
  | `${typeof HOMES_CONNECTIONS_BASE}/consents/confirm`
  | `${typeof HOMES_CONNECTIONS_BASE}/consents/decline`;

export function connectionsOverviewPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/overview`;
}

export function listInterestRequestsPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/interests`;
}

export function listInterestedPeoplePath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/requests`;
}

export function listConnectionsPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/connections`;
}

export function reviewInterestPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/interests/review`;
}

export function confirmInterestPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/interests/confirm`;
}

export function withdrawInterestPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/interests/withdraw`;
}

export function reviewConsentPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/consents/review`;
}

export function confirmConsentPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/consents/confirm`;
}

export function declineConsentPath(): HomesConnectionPath {
  return `${HOMES_CONNECTIONS_BASE}/consents/decline`;
}

/** One key per action, so a retry of the same action is the same action. */
export function newRequestId(): string {
  return `mobile-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function interestReviewBody(matchId: string): { matchId: string } {
  return { matchId };
}

export function interestConfirmBody(token: string, requestId: string): { token: string; requestId: string } {
  return { token, requestId };
}

export function interestWithdrawBody(interestId: string, requestId: string): { interestId: string; requestId: string } {
  return { interestId, requestId };
}

export function consentReviewBody(interestId: string): { interestId: string } {
  return { interestId };
}

export function consentConfirmBody(token: string, requestId: string): { token: string; requestId: string } {
  return { token, requestId };
}

export function consentDeclineBody(interestId: string, requestId: string): { interestId: string; requestId: string } {
  return { interestId, requestId };
}
