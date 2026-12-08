/**
 * Presentation helpers for the shipped Listings handoff. They read the same
 * canonical draft the listing service owns; nothing here changes data.
 */

import { formatAvailability, formatNaira, listingStatusLabel } from "@/features/homes/listings/format";
import type {
  HomesListingDraft,
  HomesListingDraftStepId,
  HomesListingFee,
  HomesListingMedia,
  HomesListingStatus,
} from "@/features/homes/listings/types";

/** The handoff labels its photo slots rather than faking a photo. */
export const PHOTO_SLOT_LABEL = "Photo slot · licensed apartment photo";

export const SETUP_STEP_IDS: HomesListingDraftStepId[] = [
  "role",
  "apartment",
  "rent",
  "fees",
  "availability",
  "area",
  "location",
  "media",
  "review",
];

export const SETUP_STEP_TITLES: Record<HomesListingDraftStepId, string> = {
  role: "Who is listing",
  apartment: "Apartment type",
  rent: "Rent",
  fees: "Other fees",
  availability: "Availability",
  area: "Public area",
  location: "Exact location",
  media: "Photos and walkthrough",
  review: "Review",
};

/** "Step 8 of 9" always counts all nine steps, even when one is skipped. */
export function stepNumber(stepId: HomesListingDraftStepId): number {
  return SETUP_STEP_IDS.indexOf(stepId) + 1;
}

export function stepTitle(stepId: HomesListingDraftStepId): string {
  return SETUP_STEP_TITLES[stepId];
}

export function stepIndexToId(step: number): HomesListingDraftStepId {
  return SETUP_STEP_IDS[Math.min(Math.max(step, 1), SETUP_STEP_IDS.length) - 1] ?? "role";
}

export function visibleMedia(media: HomesListingMedia[]): HomesListingMedia[] {
  return media.filter((item) => item.status !== "removed");
}

export function mediaCountLabel(media: HomesListingMedia[]): string {
  const live = visibleMedia(media);
  if (live.length === 0) return "0 media";
  const photos = live.filter((item) => item.mediaType === "photo").length;
  const videos = live.length - photos;
  const parts: string[] = [];
  if (photos > 0) parts.push(`${photos} photo${photos === 1 ? "" : "s"}`);
  if (videos > 0) parts.push(`${videos} video${videos === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

/** A summary only carries a count, so the row reads "3 media". */
export function mediaCountText(count: number): string {
  return `${Math.max(0, count)} media`;
}

export function mediaTileLabel(media: HomesListingMedia): string {
  if (media.status === "rejected") return "Not approved";
  return media.mediaType === "video" ? "Walkthrough video" : "Photo";
}

/** "₦3,500,000 annual" — the handoff's one-line rent fact. */
export function rentLabel(minorUnits: number | undefined, period: "monthly" | "annual" | undefined): string {
  if (minorUnits === undefined || !period) return "—";
  return `${formatNaira(minorUnits)} ${period}`;
}

/** The fact card keeps the amount and the period on separate type styles. */
export function rentAmount(minorUnits: number | undefined): string {
  return formatNaira(minorUnits);
}

export function rentPeriodLabel(period: "monthly" | "annual" | undefined): string {
  if (period === "annual") return "annual";
  if (period === "monthly") return "monthly";
  return "";
}

export function availabilitySentence(date: string | undefined): string {
  if (!date) return "Availability not set";
  return `Available ${formatAvailability(date)}`;
}

export function listingTitle(draft: { apartmentType?: string; areaLabel?: string }): string {
  const parts = [draft.apartmentType, draft.areaLabel].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  return parts.length > 0 ? parts.join(" · ") : "Apartment listing";
}

export function feesSummary(draft: Pick<HomesListingDraft, "fees" | "feesConfirmed" | "rentalCosts">): string {
  if (draft.rentalCosts) return draft.rentalCosts.charges.map(fee => `${fee.label}: ${fee.amountMinorUnits === undefined ? "Not yet confirmed" : formatNaira(fee.amountMinorUnits)} (${fee.inclusion === "included" ? "included" : fee.inclusion === "separate" ? "paid separately" : "not yet confirmed"})`).join(" · ") || "No other disclosed charges";
  if (draft.fees.length > 0) {
    return draft.fees
      .map((fee) => `${fee.label} ${formatNaira(fee.amountMinorUnits)}`)
      .join(" · ");
  }
  return draft.feesConfirmed ? "No other fees" : "—";
}

export function feesLabel(fees: HomesListingFee[]): string {
  return fees.length > 0 ? fees.map((fee) => fee.label).join(", ") : "No other fees";
}

export function relativeUpdatedLabel(updatedAt: string | undefined): string {
  if (!updatedAt) return "Updated recently";
  const parsed = Date.parse(updatedAt);
  if (Number.isNaN(parsed)) return "Updated recently";
  const minutes = Math.max(1, Math.round((Date.now() - parsed) / 60_000));
  if (minutes < 60) return `Updated ${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Updated ${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `Updated ${days}d ago`;
  return `Updated ${new Date(parsed).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}`;
}

export type StatusTone = "success" | "danger" | "info" | "neutral" | "attention" | "promo";

export function statusTone(status: HomesListingStatus): StatusTone {
  switch (status) {
    case "published":
      return "success";
    case "rejected":
      return "danger";
    case "review":
      return "info";
    default:
      return "neutral";
  }
}

export function statusLabel(status: HomesListingStatus): string {
  if (status === "review") return "In review";
  return listingStatusLabel(status);
}

/** The check glyph the handoff pairs with each status pill. */
export function statusIcon(status: HomesListingStatus): "checkCircle" | "warning" | "clock" | "policy" | "close" | "pencil" {
  switch (status) {
    case "published":
      return "checkCircle";
    case "rejected":
      return "warning";
    case "review":
      return "clock";
    case "withdrawn":
      return "close";
    case "expired":
      return "clock";
    default:
      return "pencil";
  }
}

export type ReviewRowKey =
  | "role"
  | "apartment"
  | "rent"
  | "fees"
  | "availability"
  | "area"
  | "location"
  | "media";

export type ReviewRow = {
  key: ReviewRowKey;
  label: string;
  step: HomesListingDraftStepId;
  /** Domain missing-field names that this row covers. */
  missingFields: string[];
  value: (draft: HomesListingDraft) => string;
};

/** The eight rows the Review screen and the publish sheet both summarise. */
export const REVIEW_ROWS: ReviewRow[] = [
  {
    key: "role",
    label: "Who is listing",
    step: "role",
    missingFields: ["lister role"],
    value: (draft) => {
      if (draft.relationshipLabel) return draft.relationshipLabel;
      if (draft.listerRole === "moving_out") return "I'm moving out";
      if (draft.listerRole === "landlord") return "I'm the landlord";
      if (draft.listerRole === "agent") return draft.agencyName ? `Agent · ${draft.agencyName}` : "I'm an agent";
      return "—";
    },
  },
  {
    key: "apartment",
    label: "Apartment type",
    step: "apartment",
    missingFields: ["apartment type"],
    value: (draft) => draft.apartmentType ?? "—",
  },
  {
    key: "rent",
    label: "Rent",
    step: "rent",
    missingFields: ["rent and period", "rent periods due upfront"],
    value: (draft) =>
      draft.rentMinorUnits !== undefined
        ? `${formatNaira(draft.rentMinorUnits)} · ${rentPeriodLabel(draft.rentPeriod) || "not stated"}`
        : "—",
  },
  {
    key: "fees",
    label: "Other fees",
    step: "fees",
    missingFields: ["associated fees"],
    value: (draft) => feesSummary(draft),
  },
  {
    key: "availability",
    label: "Availability",
    step: "availability",
    missingFields: ["availability date"],
    value: (draft) => (draft.availabilityDate ? formatAvailability(draft.availabilityDate) : "—"),
  },
  {
    key: "area",
    label: "Public area",
    step: "area",
    missingFields: ["safe area label"],
    value: (draft) => draft.areaLabel ?? "—",
  },
  {
    key: "location",
    label: "Exact location",
    step: "location",
    missingFields: ["canonical location"],
    value: (draft) => (draft.hasExactLocation ? "Private" : "—"),
  },
  {
    key: "media",
    label: "Photos and walkthrough",
    step: "media",
    missingFields: ["interior photo or walkthrough", "exterior or surroundings media"],
    value: (draft) => mediaCountLabel(draft.media),
  },
];

export function isRowComplete(draft: HomesListingDraft, row: ReviewRow): boolean {
  return !row.missingFields.some((field) => draft.missingFields.includes(field));
}

/** The four fact rows in the publish confirmation sheet. */
export function publishSummaryRows(draft: HomesListingDraft): { label: string; value: string }[] {
  return [
    { label: "Apartment type", value: draft.apartmentType ?? "—" },
    { label: "Area", value: draft.areaLabel ?? "—" },
    {
      label: "Rent",
      value: draft.rentMinorUnits !== undefined ? `${formatNaira(draft.rentMinorUnits)} ${rentPeriodLabel(draft.rentPeriod)}` : "—",
    },
    { label: "Fees", value: feesSummary(draft) },
    { label: "Availability", value: draft.availabilityDate ? formatAvailability(draft.availabilityDate) : "—" },
    { label: "Media", value: mediaCountLabel(draft.media) },
  ];
}

export const AREA_SUGGESTIONS = ["Gwarinpa, Abuja", "Wuse 2, Abuja", "Maitama, Abuja", "Lekki, Lagos", "Yaba, Lagos"];

export const APARTMENT_TYPE_SUGGESTIONS = ["Studio", "1 bedroom", "2 bedroom", "Duplex", "Self-contained"];
