// The shapes the Homes privacy and notification backend returns. They mirror
// the backend module so a change on either side shows up as a type error.

export type HomesNotificationKind = "match_alert" | "interest_request" | "connection_update" | "inspection_opportunity";

export type HomesAlertPreference = {
  kind: HomesNotificationKind;
  enabled: boolean;
};

export type HomesDeviceToken = {
  id: string;
  tenantId: string;
  participantId: string;
  sessionId?: string;
  platform: "ios" | "android" | "web";
  appVersion?: string;
  status: "active" | "revoked" | "replaced";
  revokedReason?: string;
  revokedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type HomesAlertConsent = {
  searchId: string;
  status: string;
  areaLabel?: string;
  apartmentType?: string;
  maxRentMinorUnits?: number;
  maxRentPeriod?: "monthly" | "annual";
  notificationConsent: boolean;
  notificationPreference?: string;
  notificationConsentAt?: string;
  version: number;
  updatedAt: string;
};

export type HomesPrivacySettings = {
  exactLocationVisible: boolean;
  contactVisibleAfterIntroduction: boolean;
  updatedAt?: string;
};

export type HomesNotificationSettingsBundle = {
  preferences: HomesAlertPreference[];
  allowedPreferences: string[];
  devices: HomesDeviceToken[];
  searches: HomesAlertConsent[];
  privacy: HomesPrivacySettings;
};

export type HomesDeviceNotification = {
  id: string;
  kind: HomesNotificationKind;
  title: string;
  body: string;
  deepLink: string;
  targetType: string;
  targetId: string;
  status: "queued" | "delivered" | "failed" | "suppressed";
  attempts: number;
  readAt?: string;
  deliveredAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
};

export type HomesNotificationTarget = {
  targetType: string;
  targetId: string;
  screen: string;
  headline: string;
  detail?: string;
};

export type HomesReportReason = {
  reasonCode: string;
  label: string;
  guidance: string;
  evidenceKinds: string[];
  requiresEvidence: boolean;
};

export type HomesReportEvidence = { kind: string; note: string };

export type HomesListingReport = {
  id: string;
  listingId: string;
  reason: string;
  details?: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  evidence: HomesReportEvidence[];
};

export type HomesPrivacyRequestStatus =
  | "received"
  | "processing"
  | "completed"
  | "completed_with_retained_records"
  | "cannot_complete";

export type HomesPrivacyRequest = {
  id: string;
  requestType: "search_deletion" | "homes_information_deletion";
  subjectId?: string;
  status: HomesPrivacyRequestStatus;
  deletedSummary: string;
  retainedRecords: string[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

export type HomesHelpTopic = {
  id: string;
  title: string;
  summary: string;
  sections: { heading: string; body: string }[];
};

export const HOMES_NOTIFICATION_KIND_LABELS: Record<HomesNotificationKind, string> = {
  inspection_opportunity: "Inspection opportunities",
  match_alert: "Matches",
  interest_request: "Interests",
  connection_update: "Introductions",
};
