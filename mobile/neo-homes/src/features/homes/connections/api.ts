import { apiFetch } from "@/lib/local-api";

import {
  confirmConsentPath,
  confirmInterestPath,
  connectionsOverviewPath,
  consentConfirmBody,
  consentDeclineBody,
  consentReviewBody,
  declineConsentPath,
  interestConfirmBody,
  interestReviewBody,
  interestWithdrawBody,
  listConnectionsPath,
  listInterestedPeoplePath,
  listInterestRequestsPath,
  newRequestId,
  reviewConsentPath,
  reviewInterestPath,
  withdrawInterestPath,
} from "./paths";
import type {
  ConnectionsOverview,
  HomesConnection,
  HomesConnectionCard,
  HomesConnectionConsent,
  HomesConnectionReview,
  HomesInterestedPerson,
  HomesInterestRequest,
} from "./types";

/**
 * The typed client for the Homes interest lane.
 *
 * Every call goes to the canonical backend through the shared transport, so
 * the app reads and writes the same records the WhatsApp channel uses.
 */

export class HomesConnectionsApiError extends Error {
  constructor(public readonly status: number, public readonly code?: string, message?: string) {
    super(message ?? code ?? `Request failed (${status})`);
    this.name = "HomesConnectionsApiError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(path, init);
  const body = (await response.json().catch(() => null)) as ({ error?: string; message?: string } & T) | null;
  if (!response.ok) {
    throw new HomesConnectionsApiError(response.status, body?.error, body?.message);
  }
  return (body ?? ({} as T)) as T;
}

function post(body: unknown): RequestInit {
  return { method: "POST", body: JSON.stringify(body) };
}

export async function listInterestRequests(): Promise<{ requests: HomesInterestRequest[]; cards: HomesConnectionCard[] }> {
  return await request(listInterestRequestsPath());
}

export async function listInterestedPeople(): Promise<{ people: HomesInterestedPerson[]; cards: HomesConnectionCard[] }> {
  return await request(listInterestedPeoplePath());
}

export async function listConnections(): Promise<{ connections: HomesConnection[] }> {
  return await request(listConnectionsPath());
}

export async function loadConnectionsOverview(): Promise<ConnectionsOverview> {
  let result: ConnectionsOverview;
  try {
    result = await request<ConnectionsOverview>(connectionsOverviewPath());
  } catch (error) {
    // Older Homes servers do not register the overview route.
    if (!(error instanceof HomesConnectionsApiError && error.status === 404 && error.code === "homes_route_unavailable")) throw error;
    const [requests, people, connections] = await Promise.all([listInterestRequests(), listInterestedPeople(), listConnections()]);
    result = { requests: requests.requests, people: people.people, connections: connections.connections };
  }
  if (![result.requests, result.people, result.connections].every(Array.isArray)) {
    throw new Error("This request could not be completed. Try again.");
  }
  return result;
}

/** Start a review of one apartment. Feature 27. */
export async function reviewInterest(matchId: string): Promise<{ review: HomesConnectionReview; card: HomesConnectionCard | null }> {
  return await request(reviewInterestPath(), post(interestReviewBody(matchId)));
}

/** Send the interest the seeker reviewed. Feature 27. */
export async function confirmInterest(token: string): Promise<{ review: HomesConnectionReview; card: HomesConnectionCard | null }> {
  return await request(confirmInterestPath(), post(interestConfirmBody(token, newRequestId())));
}

/** Withdraw an interest before the introduction. Feature 30. */
export async function withdrawInterest(interestId: string): Promise<{ review: HomesConnectionReview; card: HomesConnectionCard | null }> {
  return await request(withdrawInterestPath(), post(interestWithdrawBody(interestId, newRequestId())));
}

/** Start a lister review of a request. Feature 29. */
export async function reviewConsent(interestId: string): Promise<{ consent: HomesConnectionConsent; card: HomesConnectionCard | null }> {
  return await request(reviewConsentPath(), post(consentReviewBody(interestId)));
}

/** Approve sharing contact details. Feature 29. */
export async function confirmConsent(token: string): Promise<{ consent: HomesConnectionConsent }> {
  return await request(confirmConsentPath(), post(consentConfirmBody(token, newRequestId())));
}

/** Decline a request. Feature 29. */
export async function declineConsent(interestId: string): Promise<{ consent: HomesConnectionConsent }> {
  return await request(declineConsentPath(), post(consentDeclineBody(interestId, newRequestId())));
}
