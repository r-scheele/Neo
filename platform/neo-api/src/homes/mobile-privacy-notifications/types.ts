import type { IncomingMessage, ServerResponse } from "node:http";

import type { AppDatabase } from "../../shared/db";

/**
 * The session shape this lane needs. The foundation lane owns the canonical
 * session type, so this is a structural subset of it: the foundation session
 * satisfies this shape without a cast, and this lane keeps working while the
 * shared transport lands.
 */
export type HomesMobilePrivacySession = {
  sessionId: string;
  tenantId: string;
  participantId: string;
  conversationIdentity: string;
  canonicalPhone: string;
  displayName?: string | null;
  userId?: string | null;
  isStaff?: boolean;
  staffRole?: string | null;
  createdAt?: string;
  expiresAt?: string;
};

/**
 * The route context this lane needs. The foundation lane passes its own wider
 * context in, so only the fields guaranteed by the shared contract are named.
 */
export type HomesMobilePrivacyRouteContext = {
  req?: IncomingMessage;
  res?: ServerResponse;
  url: URL;
  method: string;
  pathname: string;
  db: AppDatabase;
  requireSession: () => Promise<HomesMobilePrivacySession>;
  readJsonBody: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (status: number, payload: unknown) => void;
  config?: { APP_ENV?: string } | undefined;
};

export type HomesMobileFeatureHandler = (ctx: HomesMobilePrivacyRouteContext) => Promise<boolean>;

export type HomesNotificationKind = "match_alert" | "interest_request" | "connection_update" | "inspection_opportunity";

export const HOMES_PRIVACY_REQUEST_TYPES = ["search_deletion", "homes_information_deletion"] as const;
export type HomesPrivacyRequestType = (typeof HOMES_PRIVACY_REQUEST_TYPES)[number];

export const HOMES_PRIVACY_REQUEST_STATUSES = [
  "received",
  "processing",
  "completed",
  "completed_with_retained_records",
  "cannot_complete",
] as const;
export type HomesPrivacyRequestStatus = (typeof HOMES_PRIVACY_REQUEST_STATUSES)[number];

export const HOMES_DEVICE_PLATFORMS = ["ios", "android", "web"] as const;
export type HomesDevicePlatform = (typeof HOMES_DEVICE_PLATFORMS)[number];

export function homesPrivacyRequestType(value: unknown): HomesPrivacyRequestType {
  if (typeof value === "string" && (HOMES_PRIVACY_REQUEST_TYPES as readonly string[]).includes(value)) {
    return value as HomesPrivacyRequestType;
  }
  throw new Error("Homes privacy request type is not supported.");
}

export function homesDevicePlatform(value: unknown): HomesDevicePlatform {
  if (typeof value === "string" && (HOMES_DEVICE_PLATFORMS as readonly string[]).includes(value)) return value as HomesDevicePlatform;
  throw new Error("Homes device platform is not supported.");
}
