import { apiJson } from "@/lib/local-api";

import type {
  HomesAlertConsent,
  HomesDeviceNotification,
  HomesDeviceToken,
  HomesHelpTopic,
  HomesListingReport,
  HomesNotificationSettingsBundle,
  HomesNotificationTarget,
  HomesPrivacyRequest,
  HomesPrivacySettings,
  HomesReportEvidence,
  HomesReportReason,
} from "./types";

const BASE = "/api/homes/privacy-notifications";

function post<T>(path: string, body?: unknown, method = "POST"): Promise<T> {
  return apiJson<T>(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

export function fetchNotificationSettings(): Promise<HomesNotificationSettingsBundle> {
  return apiJson<HomesNotificationSettingsBundle>(`${BASE}/settings`);
}

export function updateNotificationPreference(
  kind: string,
  enabled: boolean,
): Promise<{ preferences: { kind: string; enabled: boolean }[] }> {
  return post(`${BASE}/settings`, { kind, enabled }, "PUT");
}

export function fetchAlertConsents(): Promise<{ searches: HomesAlertConsent[]; allowedPreferences: string[] }> {
  return apiJson<{ searches: HomesAlertConsent[]; allowedPreferences: string[] }>(`${BASE}/alert-consents`);
}

export function updateAlertConsent(input: {
  searchId: string;
  consent: boolean;
  preference?: string;
}): Promise<{ search: HomesAlertConsent }> {
  return post(
    `${BASE}/alert-consents/${encodeURIComponent(input.searchId)}`,
    {
      consent: input.consent,
      ...(input.preference ? { preference: input.preference } : {}),
      sourceEventId: `mobile-alert-consent-${input.searchId}-${input.consent ? "on" : "off"}-${Date.now()}`,
    },
    "PUT",
  );
}

export function fetchDevices(): Promise<{ devices: HomesDeviceToken[] }> {
  return apiJson<{ devices: HomesDeviceToken[] }>(`${BASE}/devices`);
}

export function registerDevice(input: {
  platform: "ios" | "android" | "web";
  pushToken: string;
  appVersion?: string;
}): Promise<{ device: HomesDeviceToken; created: boolean; replacedAccount: boolean }> {
  return post(`${BASE}/devices`, input);
}

export function revokeDevice(deviceId: string): Promise<{ revoked: boolean }> {
  return post(`${BASE}/devices/${encodeURIComponent(deviceId)}`, undefined, "DELETE");
}

export function fetchNotifications(limit = 50): Promise<{ notifications: HomesDeviceNotification[] }> {
  return apiJson<{ notifications: HomesDeviceNotification[] }>(`${BASE}/notifications?limit=${limit}`);
}

export function markNotificationRead(notificationId: string): Promise<{ read: boolean }> {
  return post(`${BASE}/notifications/${encodeURIComponent(notificationId)}/read`);
}

export function fetchNotificationTarget(
  notificationId: string,
): Promise<{ notification: HomesDeviceNotification; target: HomesNotificationTarget }> {
  return apiJson<{ notification: HomesDeviceNotification; target: HomesNotificationTarget }>(
    `${BASE}/notifications/${encodeURIComponent(notificationId)}/target`,
  );
}

export function fetchReportReasons(): Promise<{ reasons: HomesReportReason[] }> {
  return apiJson<{ reasons: HomesReportReason[] }>(`${BASE}/report-reasons`);
}

export function fetchMyReports(): Promise<{ reports: HomesListingReport[] }> {
  return apiJson<{ reports: HomesListingReport[] }>(`${BASE}/reports`);
}

export function submitReport(input: {
  sourceEventId: string;
  listingId: string;
  reasonCode: string;
  details?: string;
  evidence?: HomesReportEvidence[];
}): Promise<{ report: HomesListingReport }> {
  return post(`${BASE}/reports`, {
    ...input,
    sourceEventId: input.sourceEventId,
  });
}

export function fetchPrivacy(): Promise<{ settings: HomesPrivacySettings; requests: HomesPrivacyRequest[] }> {
  return apiJson<{ settings: HomesPrivacySettings; requests: HomesPrivacyRequest[] }>(`${BASE}/privacy`);
}

export function updatePrivacy(input: {
  exactLocationVisible?: boolean;
  contactVisibleAfterIntroduction?: boolean;
}): Promise<{ settings: HomesPrivacySettings }> {
  return post(`${BASE}/privacy`, input, "PUT");
}

export function createPrivacyRequest(input: {
  requestType: "search_deletion" | "homes_information_deletion";
  subjectId?: string;
  sourceEventId: string;
}): Promise<{ request: HomesPrivacyRequest; reviewSummary?: string; confirmationToken?: string }> {
  return post(`${BASE}/privacy/requests`, {
    requestType: input.requestType,
    ...(input.subjectId ? { subjectId: input.subjectId } : {}),
    sourceEventId: input.sourceEventId,
  });
}

export function confirmPrivacyRequest(requestId: string): Promise<{ request: HomesPrivacyRequest }> {
  return post(`${BASE}/privacy/requests/${encodeURIComponent(requestId)}/confirm`, {
    confirmationEventId: `mobile-privacy-confirm-${requestId}-${Date.now()}`,
  });
}

export function fetchHelp(): Promise<{ topics: HomesHelpTopic[] }> {
  return apiJson<{ topics: HomesHelpTopic[] }>(`${BASE}/help`);
}

export function fetchHelpTopic(topicId: string): Promise<{ topic: HomesHelpTopic }> {
  return apiJson<{ topic: HomesHelpTopic }>(`${BASE}/help/${encodeURIComponent(topicId)}`);
}
