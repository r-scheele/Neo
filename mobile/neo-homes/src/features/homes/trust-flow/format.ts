/**
 * Presentation helpers for the inspection and staff handoff screens. They
 * read the same records the existing hooks own; nothing here stores data.
 */

import type {
  InspectionBookingStatus,
  InspectionRequestStatus,
} from "@/features/homes/inspection-trust/types";

export function naira(minorUnits: number | undefined | null): string {
  if (minorUnits === undefined || minorUnits === null || !Number.isFinite(minorUnits)) return "—";
  const major = minorUnits / 100;
  const hasCents = minorUnits % 100 !== 0;
  return `₦${major.toLocaleString("en-NG", { minimumFractionDigits: hasCents ? 2 : 0, maximumFractionDigits: 2 })}`;
}

export function rentLine(listing: { rentMinorUnits?: number | null; rentPeriod?: string | null } | undefined | null): string {
  if (!listing || listing.rentMinorUnits === null || listing.rentMinorUnits === undefined) return "Rent not set";
  const period = listing.rentPeriod === "annual" ? "annual" : listing.rentPeriod === "monthly" ? "monthly" : "";
  return `${naira(listing.rentMinorUnits)}${period ? ` ${period}` : ""}`;
}

export function listingTitle(
  listing: { apartmentType?: string | null; areaLabel?: string | null } | undefined | null,
  fallback = "Apartment listing",
): string {
  if (!listing) return fallback;
  const parts = [listing.apartmentType, listing.areaLabel].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  return parts.length > 0 ? parts.join(" · ") : fallback;
}

export function dateLabel(iso: string | undefined | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export function dateTimeLabel(iso: string | undefined | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function timeLabel(iso: string | undefined | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/** "2h ago", "3d ago" — the handoff's compact age. */
export function ageLabel(iso: string | undefined | null): string {
  if (!iso) return "recently";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "recently";
  const minutes = Math.max(1, Math.round((Date.now() - parsed) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return dateLabel(iso);
}

export function words(value: string | undefined | null): string {
  if (!value) return "—";
  return value
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function lowerWords(value: string): string {
  return words(value).toLowerCase().replace(/^\w/, (letter) => letter.toUpperCase());
}

/* -------------------------------------------------------------------------- */
/* Inspection presentation                                                     */
/* -------------------------------------------------------------------------- */

export type TimelineState = "done" | "current" | "future";

export type TimelineItem = {
  label: string;
  state: TimelineState;
  now?: boolean;
  detail?: string;
};

export const INSPECTION_TIMELINE = ["Requested", "Agent assigned", "Visit scheduled", "Report ready", "Closed"] as const;

/** The five-node inspection timeline, or the two-node cancelled one. */
export function inspectionTimeline(status: InspectionRequestStatus): TimelineItem[] {
  if (status === "cancelled" || status === "expired") {
    return [
      { label: "Requested", state: "done" },
      { label: status === "cancelled" ? "Cancelled" : "Expired", state: "current", now: true },
    ];
  }
  const activeIndex =
    status === "pending_assignment"
      ? 0
      : status === "awaiting_confirmation"
        ? 1
        : status === "confirmed" || status === "in_progress"
          ? 2
          : 3; // completed and disputed
  return INSPECTION_TIMELINE.map((label, index) => {
    if (index < activeIndex) return { label, state: "done" as const };
    if (index === activeIndex) return { label, state: "current" as const, now: true };
    return { label, state: "future" as const };
  });
}

export type InspectionAlertCopy = { title: string; detail: string; tone: "neutral" | "info" | "success" | "danger" };

export function inspectionStatusAlert(status: InspectionRequestStatus): InspectionAlertCopy {
  switch (status) {
    case "pending_assignment":
      return { title: "Requested", detail: "No inspection agent covers this area yet. Homes will look for one.", tone: "info" };
    case "awaiting_confirmation":
      return { title: "Agent assigned", detail: "Read the quote and confirm the time you want before anything is booked.", tone: "info" };
    case "confirmed":
    case "in_progress":
      return { title: "Visit scheduled", detail: "The inspection is booked. You can reschedule or cancel it below.", tone: "success" };
    case "completed":
      return { title: "Report ready", detail: "The report is here. Homes staff still review it before a listing is verified.", tone: "success" };
    case "cancelled":
      return { title: "Cancelled", detail: "The inspection was cancelled. No cancellation fee applies.", tone: "neutral" };
    case "expired":
      return { title: "Expired", detail: "The quote ran out before it was confirmed. Ask for a new one.", tone: "danger" };
    case "disputed":
      return { title: "Disputed", detail: "Homes staff will look at this dispute. The inspection report stays on file until they decide.", tone: "danger" };
    default:
      return { title: words(status), detail: "", tone: "neutral" };
  }
}

export type RequestPill = { label: string; tone: "success" | "danger" | "info" | "neutral" | "attention" | "promo" };

/** The pill the list and detail screens put on a request. */
export function requestPill(status: InspectionRequestStatus): RequestPill {
  switch (status) {
    case "completed":
      return { label: "Report ready", tone: "success" };
    case "confirmed":
    case "in_progress":
      return { label: "Visit scheduled", tone: "info" };
    case "pending_assignment":
    case "awaiting_confirmation":
      return { label: status === "pending_assignment" ? "Requested" : "Quote ready", tone: "attention" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
    case "expired":
      return { label: "Expired", tone: "danger" };
    case "disputed":
      return { label: "Disputed", tone: "danger" };
    default:
      return { label: words(status), tone: "neutral" };
  }
}

export function bookingPill(status: InspectionBookingStatus): RequestPill {
  switch (status) {
    case "completed":
      return { label: "Report ready", tone: "success" };
    case "cancelled":
      return { label: "Cancelled", tone: "neutral" };
    case "disputed":
      return { label: "Disputed", tone: "danger" };
    case "confirmed":
    case "rescheduled":
    case "in_progress":
      return { label: "Visit scheduled", tone: "info" };
    default:
      return { label: words(status), tone: "neutral" };
  }
}

/* -------------------------------------------------------------------------- */
/* Staff presentation                                                          */
/* -------------------------------------------------------------------------- */

export type StaffPill = { label: string; tone: "success" | "danger" | "info" | "neutral" | "attention" | "promo" };

export function listingModerationPill(status: string, openReports: number): StaffPill {
  if (openReports > 0) return { label: "Reported", tone: "attention" };
  if (status === "rejected") return { label: "Rejected", tone: "danger" };
  if (status === "review") return { label: "Pending", tone: "info" };
  if (status === "published") return { label: "Published", tone: "success" };
  if (status === "draft") return { label: "Draft", tone: "neutral" };
  return { label: words(status), tone: "neutral" };
}

export function reportReasonLabel(reason: string): string {
  const labels: Record<string, string> = {
    safety_concern: "Safety concern",
    suspected_fraud: "Suspected fraud",
    wrong_details: "Wrong details",
    already_taken: "Already taken",
    other: "Other",
  };
  return labels[reason] ?? words(reason);
}

export function reportReasonDanger(reason: string): boolean {
  return reason === "safety_concern" || reason === "suspected_fraud";
}

export function reportStatusPill(status: string): StaffPill {
  switch (status) {
    case "open":
      return { label: "Open", tone: "danger" };
    case "reviewing":
      return { label: "In review", tone: "info" };
    case "resolved":
      return { label: "Resolved", tone: "success" };
    case "dismissed":
      return { label: "Dismissed", tone: "neutral" };
    default:
      return { label: words(status), tone: "neutral" };
  }
}

export function grantStatusPill(status: string): StaffPill {
  switch (status) {
    case "active":
      return { label: "Active", tone: "success" };
    case "pending_review":
      return { label: "Pending", tone: "info" };
    case "revoked":
      return { label: "Revoked", tone: "neutral" };
    case "expired":
      return { label: "Expired", tone: "neutral" };
    default:
      return { label: words(status), tone: "neutral" };
  }
}

export function grantSource(source: string): string {
  if (source === "paid" || source === "payment_evidence" || source === "payment") return "Paid";
  if (source === "operations" || source === "operations_grant" || source === "staff") return "Operations";
  return words(source);
}

const ACTIVITY_LABELS: Record<string, string> = {
  listing_draft_created: "Draft created",
  listing_published: "Published",
  listing_rejected: "Rejected",
  listing_withdrawn: "Withdrawn",
  listing_expired: "Expired",
  listing_review_requested: "Review requested",
  access_grant_created: "Pass created",
  access_grant_activated: "Pass active",
  access_grant_revoked: "Revoked",
  access_grant_expired: "Pass expired",
  listing_report_created: "Report sent",
  listing_report_reviewed: "Report in review",
  listing_report_resolved: "Report resolved",
  listing_report_dismissed: "Report dismissed",
  inspection_requested: "Inspection requested",
  inspection_confirmed: "Visit scheduled",
  inspection_rescheduled: "Visit rescheduled",
  inspection_completed: "Visit completed",
  inspection_cancelled: "Inspection cancelled",
  inspection_report_submitted: "Report ready",
  search_created: "Search created",
  search_activated: "Search active",
  search_paused: "Search paused",
  search_completed: "Search completed",
  match_alert_queued: "Alert queued",
  interest_expressed: "Interest expressed",
  express_interest: "Interest expressed",
  "express_interest:completed": "Interest completed",
};

const ACTIVITY_SUBJECTS: Record<string, string> = {
  homes_listing: "Listing",
  homes_search: "Search",
  homes_access_grant: "Pass",
  homes_inspection: "Inspection",
  homes_inspection_request: "Inspection",
  homes_listing_report: "Report",
  homes_match_alert: "Alert",
  alert: "Alert",
  interest: "Interest",
  homes_match: "Match",
};

/** The staff history's compact "Published · Listing" title. */
export function activityTitle(eventType: string, subjectType: string): string {
  const label = ACTIVITY_LABELS[eventType] ?? words(eventType.replaceAll(":", " "));
  const subject = ACTIVITY_SUBJECTS[subjectType] ?? words(subjectType);
  return `${label} · ${subject}`;
}

export function activityOutcome(metadata: Record<string, unknown>): { label: string; tone: "success" | "danger" } {
  const outcome = typeof metadata.outcome === "string" ? metadata.outcome : undefined;
  if (outcome === "failed" || outcome === "rejected") return { label: "Failed", tone: "danger" };
  return { label: "Done", tone: "success" };
}

export const ACTIVE_FLAGS: {
  key: "urgencyAccessEnabled" | "inspectionHiringEnabled" | "matchingEnabled" | "homesEnabled";
  label: string;
}[] = [
  { key: "urgencyAccessEnabled", label: "Urgency passes" },
  { key: "inspectionHiringEnabled", label: "Inspections" },
  { key: "matchingEnabled", label: "Instant alerts" },
  { key: "homesEnabled", label: "Listing" },
];

export type LaunchChecklistItem = { label: string; detail: string; done: boolean };

/** The launch checklist the API can evidence, derived from qualificationStatus. */
export function launchChecklist(controls: {
  qualificationStatus: { qualified: boolean; candidateSha256?: string; issues: string[]; rollbackSteps: readonly string[] };
}): LaunchChecklistItem[] {
  const { qualified, candidateSha256, issues, rollbackSteps } = controls.qualificationStatus;
  return [
    {
      label: "Deployment candidate recorded",
      detail: candidateSha256 ? "Done" : "Open",
      done: !!candidateSha256,
    },
    {
      label: "Rollback steps documented",
      detail: rollbackSteps.length > 0 ? "Done" : "Open",
      done: rollbackSteps.length > 0,
    },
    {
      label: "No qualification issues",
      detail: issues.length === 0 ? "Done" : "Open",
      done: issues.length === 0,
    },
    {
      label: "Qualified for launch",
      detail: qualified ? "Done" : "Open",
      done: qualified,
    },
  ];
}

export function metricValue(metric: { value: number | null; unit: "count" | "seconds" | "ratio" }): string {
  if (metric.value === null) return "—";
  if (metric.unit === "ratio") return metric.value.toFixed(2);
  if (metric.unit === "seconds") return `${Math.round(metric.value)}s`;
  return metric.value.toLocaleString("en-NG");
}
