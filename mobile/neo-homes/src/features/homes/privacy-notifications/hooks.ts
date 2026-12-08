import { useCallback, useRef, useState } from "react";

import {
  fetchAlertConsents,
  fetchDevices,
  fetchHelp,
  fetchMyReports,
  fetchNotificationSettings,
  fetchNotifications,
  fetchPrivacy,
  fetchReportReasons,
  confirmPrivacyRequest,
  createPrivacyRequest,
  markNotificationRead,
  revokeDevice,
  submitReport,
  updateAlertConsent,
  updateNotificationPreference,
  updatePrivacy,
} from "./api";
import type {
  HomesAlertConsent,
  HomesDeviceNotification,
  HomesDeviceToken,
  HomesHelpTopic,
  HomesListingReport,
  HomesNotificationKind,
  HomesNotificationSettingsBundle,
  HomesPrivacyRequest,
  HomesPrivacySettings,
  HomesReportEvidence,
  HomesReportReason,
} from "./types";
import { useHomesResource } from "./use-resource";

export function useHomesNotificationSettings() {
  const resource = useHomesResource<HomesNotificationSettingsBundle>("homes:notification-settings", fetchNotificationSettings);
  const [savingKind, setSavingKind] = useState<HomesNotificationKind | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const setPreference = useCallback(async (kind: HomesNotificationKind, enabled: boolean) => {
    setSavingKind(kind);
    setActionError(null);
    try {
      await updateNotificationPreference(kind, enabled);
      await resource.refresh();
    } catch (error) {
      setActionError(message(error));
    } finally {
      setSavingKind(null);
    }
  }, [resource]);

  return { ...resource, savingKind, actionError, setPreference };
}

export function useHomesAlertConsents() {
  const resource = useHomesResource<{ searches: HomesAlertConsent[]; allowedPreferences: string[] }>(
    "homes:alert-consents",
    fetchAlertConsents,
  );
  const [savingSearchId, setSavingSearchId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const setConsent = useCallback(async (searchId: string, consent: boolean, preference?: string) => {
    setSavingSearchId(searchId);
    setActionError(null);
    try {
      await updateAlertConsent({ searchId, consent, ...(preference ? { preference } : {}) });
      await resource.refresh();
    } catch (error) {
      setActionError(message(error));
    } finally {
      setSavingSearchId(null);
    }
  }, [resource]);

  return { ...resource, savingSearchId, actionError, setConsent };
}

export function useHomesNotificationInbox() {
  const resource = useHomesResource<{ notifications: HomesDeviceNotification[] }>("homes:notifications", fetchNotifications);
  const [readingId, setReadingId] = useState<string | null>(null);

  const markRead = useCallback(async (notificationId: string) => {
    setReadingId(notificationId);
    try {
      await markNotificationRead(notificationId);
      await resource.refresh();
    } finally {
      setReadingId(null);
    }
  }, [resource]);

  return { ...resource, readingId, markRead };
}

export function useHomesReportReasons() {
  return useHomesResource<{ reasons: HomesReportReason[] }>("homes:report-reasons", fetchReportReasons);
}

export function useHomesMyReports() {
  const resource = useHomesResource<{ reports: HomesListingReport[] }>("homes:my-reports", fetchMyReports);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const reportEvents = useRef(new Map<string,string>());
  const [submitted, setSubmitted] = useState<HomesListingReport | null>(null);

  const report = useCallback(async (input: { listingId: string; reasonCode: string; details?: string; evidence?: HomesReportEvidence[] }) => {
    setSubmitting(true);
    setActionError(null);
    try {
      const key=JSON.stringify(input);
      const sourceEventId=reportEvents.current.get(key) ?? `mobile-report-${Date.now()}`;
      reportEvents.current.set(key,sourceEventId);
      const result = await submitReport({ ...input, sourceEventId });
      reportEvents.current.delete(key);
      setSubmitted(result.report);
      await resource.refresh();
      return result.report;
    } catch (error) {
      setActionError(message(error));
      return null;
    } finally {
      setSubmitting(false);
    }
  }, [resource]);

  return { ...resource, submitting, actionError, submitted, report };
}

export function useHomesPrivacy() {
  const resource = useHomesResource<{ settings: HomesPrivacySettings; requests: HomesPrivacyRequest[] }>(
    "homes:privacy",
    fetchPrivacy,
  );
  const [working, setWorking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const requestEvents = useRef(new Map<string, string>());
  const [reviewSummary, setReviewSummary] = useState<string | null>(null);

  const update = useCallback(async (input: { exactLocationVisible?: boolean; contactVisibleAfterIntroduction?: boolean }) => {
    setWorking(true);
    setActionError(null);
    try {
      await updatePrivacy(input);
      await resource.refresh();
    } catch (error) {
      setActionError(message(error));
    } finally {
      setWorking(false);
    }
  }, [resource]);

  const openRequest = useCallback(async (input: { requestType: "search_deletion" | "homes_information_deletion"; subjectId?: string }) => {
    setWorking(true);
    setActionError(null);
    setReviewSummary(null);
    try {
      const key = `${input.requestType}:${input.subjectId ?? "all"}`;
      const sourceEventId = requestEvents.current.get(key) ?? `mobile-privacy-${key}-${Date.now()}`;
      requestEvents.current.set(key, sourceEventId);
      const created = await createPrivacyRequest({ ...input, sourceEventId });
      setReviewSummary(created.reviewSummary ?? null);
      await resource.refresh();
      return created.request;
    } catch (error) {
      setActionError(message(error));
      return null;
    } finally {
      setWorking(false);
    }
  }, [resource]);

  const confirmRequest = useCallback(async (requestId: string) => {
    setWorking(true);
    setActionError(null);
    try {
      const confirmed = await confirmPrivacyRequest(requestId);
      await resource.refresh();
      return confirmed.request;
    } catch (error) {
      setActionError(message(error));
      return null;
    } finally {
      setWorking(false);
    }
  }, [resource]);

  return { ...resource, working, actionError, reviewSummary, update, openRequest, confirmRequest };
}

export function useHomesDevices() {
  const resource = useHomesResource<{ devices: HomesDeviceToken[] }>("homes:devices", fetchDevices);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const revoke = useCallback(async (deviceId: string) => {
    setRevokingId(deviceId);
    setActionError(null);
    try {
      await revokeDevice(deviceId);
      await resource.refresh();
    } catch (error) {
      setActionError(message(error));
    } finally {
      setRevokingId(null);
    }
  }, [resource]);

  return { ...resource, revokingId, actionError, revoke };
}

export function useHomesHelp() {
  return useHomesResource<{ topics: HomesHelpTopic[] }>("homes:help", fetchHelp, true);
}

function message(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Something went wrong. Try again.";
}
