/**
 * Typed feature cards for the generative UI host.
 *
 * The host owns the renderer. These builders give the host a card payload
 * that carries the consent or the report action, so the same card can be
 * shown from a search, a match or a listing without the host needing to know
 * anything about the Homes privacy rules.
 */
export type HomesGenerativeActionEnvelope = {
  actionType: string;
  subjectId?: string;
  version?: number;
  confirmationId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
};

export type HomesGenerativeCard<TType extends string = string, TData = Record<string, unknown>> = {
  id: string;
  type: TType;
  title: string;
  subtitle?: string;
  version?: number;
  requiresExplicitConfirmation?: boolean;
  data: TData;
  actions?: Array<{
    id: string;
    label: string;
    tone?: "primary" | "secondary" | "danger";
    action: HomesGenerativeActionEnvelope;
  }>;
};

export type HomesAlertConsentCardData = {
  searchId: string;
  areaLabel?: string;
  apartmentType?: string;
  notificationConsent: boolean;
  notificationPreference?: string;
  allowedPreferences: string[];
};

export type HomesPrivacyReportCardData = {
  listingId: string;
  reasons: Array<{ reasonCode: string; label: string; guidance: string; evidenceKinds: string[]; requiresEvidence: boolean }>;
};

export function homesAlertConsentCard(input: {
  searchId: string;
  areaLabel?: string;
  apartmentType?: string;
  notificationConsent: boolean;
  notificationPreference?: string;
  allowedPreferences: string[];
  version?: number;
}): HomesGenerativeCard<"alert_consent_card", HomesAlertConsentCardData> {
  const data: HomesAlertConsentCardData = {
    searchId: input.searchId,
    ...(input.areaLabel ? { areaLabel: input.areaLabel } : {}),
    ...(input.apartmentType ? { apartmentType: input.apartmentType } : {}),
    notificationConsent: input.notificationConsent,
    ...(input.notificationPreference ? { notificationPreference: input.notificationPreference } : {}),
    allowedPreferences: input.allowedPreferences,
  };
  const enable = {
    id: "enable_alerts",
    label: input.notificationConsent ? "Alerts are on" : "Turn on alerts",
    tone: input.notificationConsent ? "secondary" as const : "primary" as const,
    action: {
      actionType: "homes_set_alert_consent",
      subjectId: input.searchId,
      ...(input.version !== undefined ? { version: input.version } : {}),
      idempotencyKey: `homes-alert-consent:${input.searchId}:on`,
      payload: { consent: true },
    },
  };
  const disable = {
    id: "disable_alerts",
    label: "Turn off alerts",
    tone: "secondary" as const,
    action: {
      actionType: "homes_set_alert_consent",
      subjectId: input.searchId,
      ...(input.version !== undefined ? { version: input.version } : {}),
      idempotencyKey: `homes-alert-consent:${input.searchId}:off`,
      payload: { consent: false },
    },
  };
  return {
    id: `alert_consent:${input.searchId}`,
    type: "alert_consent_card",
    title: input.areaLabel ? `Alerts for ${input.areaLabel}` : "Match alerts",
    subtitle: input.notificationConsent
      ? "You agreed to receive alerts for this search."
      : "You are following this search without alerts.",
    ...(input.version !== undefined ? { version: input.version } : {}),
    requiresExplicitConfirmation: true,
    data,
    actions: input.notificationConsent ? [disable] : [enable],
  };
}

export function homesPrivacyReportCard(input: {
  listingId: string;
  reasons: HomesPrivacyReportCardData["reasons"];
  listingLabel?: string;
}): HomesGenerativeCard<"privacy_report_card", HomesPrivacyReportCardData> {
  const data: HomesPrivacyReportCardData = { listingId: input.listingId, reasons: input.reasons };
  return {
    id: `privacy_report:${input.listingId}`,
    type: "privacy_report_card",
    title: "Report this apartment",
    subtitle: input.listingLabel ? `Tell us what is wrong with ${input.listingLabel}.` : "Tell us what is wrong with this apartment.",
    requiresExplicitConfirmation: true,
    data,
    actions: [
      {
        id: "report_listing",
        label: "Report a listing",
        tone: "danger",
        action: {
          actionType: "homes_report_listing",
          subjectId: input.listingId,
          idempotencyKey: `homes-report:${input.listingId}`,
          payload: { reasonCodes: input.reasons.map((reason) => reason.reasonCode) },
        },
      },
    ],
  };
}
