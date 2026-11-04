import type {
  InspectionAgentCard,
  InspectionBooking,
  InspectionEvidence,
  InspectionRequest,
  InspectionRequestStatus,
  InspectionService,
  InspectionSlot,
  ListingTrustSummary,
  VerificationState,
} from "./types";

/**
 * The words and the rules of the feature, kept away from the screens so
 * they can be tested on their own.
 */

/** Staff follow-up stays attached to the authorised inspection and its report. */
export function inspectionDisputeReviewAlert(request: InspectionRequest) {
  const review = request.disputeReview;
  if (request.status !== "disputed" || !review) return null;
  if (review.status === "resolved" || review.status === "dismissed") {
    return { tone: "info" as const, title: review.status === "resolved" ? "Dispute resolved" : "Dispute dismissed",
      detail: "The inspection report stays on file. This is not a property approval." };
  }
  if (review.status === "reviewing" && review.escalatedAt) {
    return { tone: "info" as const, title: "Further review requested",
      detail: [review.reason, "This dispute remains open for follow-up. The inspection report stays on file."].filter(Boolean).join(" ") };
  }
  return null;
}

/** Naira amounts arrive in minor units, one hundred to the naira. */
export function formatNaira(minorUnits: number): string {
  const naira = minorUnits / 100;
  const rounded = Math.round(naira * 100) / 100;
  const parts = rounded.toFixed(2).split(".");
  const whole = Number(parts[0]!).toLocaleString("en-NG");
  const cents = parts[1] === "00" ? "" : `.${parts[1]}`;
  return `₦${whole}${cents}`;
}

export function formatSlotTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleString("en-NG", {
    timeZone: "Africa/Lagos",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  })} WAT`;
}

export function formatDate(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" });
}

export type RequestStatusCopy = { label: string; detail: string; tone: "neutral" | "progress" | "good" | "bad" };

const REQUEST_STATUS_COPY: Record<InspectionRequestStatus, RequestStatusCopy> = {
  pending_assignment: {
    label: "Request pending",
    detail: "No inspection agent covers this area yet. Homes will look for one.",
    tone: "progress",
  },
  awaiting_confirmation: {
    label: "Quote ready",
    detail: "Read the scope, the fee and the cancellation rule, then confirm the time you want.",
    tone: "progress",
  },
  confirmed: {
    label: "Inspection booked",
    detail: "The inspection is booked. You can reschedule or cancel it below.",
    tone: "good",
  },
  in_progress: {
    label: "Inspection under way",
    detail: "The inspection agent is at the apartment.",
    tone: "progress",
  },
  completed: {
    label: "Report ready",
    detail: "The inspection report is here. Homes staff still review it before a listing is verified.",
    tone: "good",
  },
  cancelled: {
    label: "Cancelled",
    detail: "This inspection was cancelled.",
    tone: "neutral",
  },
  expired: {
    label: "Quote expired",
    detail: "The quote ran out before it was confirmed. Ask for a new one.",
    tone: "bad",
  },
  disputed: {
    label: "Disputed",
    detail: "This inspection is under review by Homes staff.",
    tone: "bad",
  },
};

export function requestStatusCopy(status: InspectionRequestStatus): RequestStatusCopy {
  return REQUEST_STATUS_COPY[status] ?? { label: status, detail: "", tone: "neutral" };
}

export type VerificationCopy = { label: string; detail: string; tone: "neutral" | "good" | "bad" | "progress" };

const VERIFICATION_COPY: Record<VerificationState, VerificationCopy> = {
  unverified: {
    label: "Not verified yet",
    detail: "This listing has no current Homes verification.",
    tone: "neutral",
  },
  pending_review: {
    label: "Under review",
    detail: "An inspection report is waiting for a Homes staff decision.",
    tone: "progress",
  },
  verified: {
    label: "Verified by Homes",
    detail: "A Homes inspection agent checked this apartment and staff reviewed the evidence.",
    tone: "good",
  },
  rejected: {
    label: "Not verified",
    detail: "Homes staff looked at the inspection and did not confirm it.",
    tone: "bad",
  },
  revoked: {
    label: "Verification withdrawn",
    detail: "Homes staff withdrew this verification.",
    tone: "bad",
  },
  expired: {
    label: "Verification expired",
    detail: "The verification ran out. A new inspection is needed to keep it.",
    tone: "bad",
  },
};

export function verificationCopy(state: VerificationState): VerificationCopy {
  return VERIFICATION_COPY[state] ?? { label: state, detail: "", tone: "neutral" };
}

/** A booking can move to another time until it starts. */
export function canReschedule(booking: InspectionBooking | undefined, now: number): boolean {
  if (!booking) return false;
  if (booking.status !== "confirmed" && booking.status !== "rescheduled") return false;
  return new Date(booking.startsAt).getTime() > now;
}

/**
 * The cancellation rule, read from the quote the guest confirmed.
 *
 * Inside the window the fee is returned in full. Outside it the quoted
 * cancellation fee applies.
 */
export function cancellationOutcome(booking: InspectionBooking | undefined, now: number): { feeMinorUnits: number; insideWindow: boolean } {
  if (!booking) return { feeMinorUnits: 0, insideWindow: true };
  const hoursUntilStart = (new Date(booking.startsAt).getTime() - now) / 3_600_000;
  const insideWindow = hoursUntilStart >= booking.cancellationWindowHours;
  return { feeMinorUnits: insideWindow ? 0 : booking.cancellationFeeMinorUnits, insideWindow };
}

export function canCancel(booking: InspectionBooking | undefined, now: number): boolean {
  if (!booking) return false;
  if (booking.status === "cancelled" || booking.status === "completed") return false;
  return new Date(booking.startsAt).getTime() > now;
}

export function canDispute(booking: InspectionBooking | undefined): boolean {
  return booking?.status === "completed";
}

export function canRate(booking: InspectionBooking | undefined): boolean {
  return booking?.status === "completed";
}

/** The agent cards are ordered by the fee, then by how many times they were rated. */
export function sortAgents(agents: InspectionAgentCard[]): InspectionAgentCard[] {
  return [...agents].sort((left, right) => {
    if (left.openSlotCount !== right.openSlotCount) return right.openSlotCount - left.openSlotCount;
    if (left.inspectionFeeMinorUnits !== right.inspectionFeeMinorUnits) return left.inspectionFeeMinorUnits - right.inspectionFeeMinorUnits;
    return left.displayName.localeCompare(right.displayName);
  });
}

export function agentRatingLabel(agent: InspectionAgentCard): string {
  if (agent.rating.count === 0) return "No ratings yet";
  const average = agent.rating.average ?? 0;
  return `${average.toFixed(1)} from ${agent.rating.count} inspection${agent.rating.count === 1 ? "" : "s"}`;
}

export function serviceLabel(service: InspectionService): string {
  const labels: Record<InspectionService, string> = {
    listing_inspection: "Listing inspection",
    move_in_check: "Move in check",
    condition_report: "Condition report",
    fraud_screening: "Fraud screening",
  };
  return labels[service] ?? service;
}

/** The lines the trust card shows, one per fact the records hold. */
export function trustSummaryLines(trust: ListingTrustSummary): { label: string; value: string }[] {
  const lines = [
    { label: "Verification", value: verificationCopy(trust.verification.state).label },
    { label: "Inspections completed", value: String(trust.inspections.completed) },
  ];
  if (trust.inspections.lastInspectedAt) lines.push({ label: "Last inspected", value: formatDate(trust.inspections.lastInspectedAt) });
  if (trust.verification.expiresAt) lines.push({ label: "Valid until", value: formatDate(trust.verification.expiresAt) });
  lines.push({ label: "Owner identity", value: trust.identity.status === "verified" ? "Checked by Homes" : trust.identity.status === "pending" ? "Being checked" : "Not checked yet" });
  lines.push({ label: "Published listings", value: String(trust.reputation.publishedListings) });
  return lines;
}

/** The evidence a guest may see, in the order they should read it. */
export function sortEvidence(evidence: InspectionEvidence[]): InspectionEvidence[] {
  const order = { photo: 0, checklist: 1, note: 2 } as const;
  return [...evidence].sort((left, right) => (order[left.kind] ?? 3) - (order[right.kind] ?? 3));
}

export function checklistLines(checklist: Record<string, unknown> | undefined): { label: string; value: string }[] {
  if (!checklist) return [];
  return Object.entries(checklist).map(([key, value]) => ({
    label: key.replace(/_/g, " "),
    value: typeof value === "string" ? value : JSON.stringify(value),
  }));
}

export function slotIsPast(slot: InspectionSlot, now: number): boolean {
  return new Date(slot.startsAt).getTime() <= now;
}
