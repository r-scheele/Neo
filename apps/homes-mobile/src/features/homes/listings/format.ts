/**
 * Presentation helpers for the Homes listing screens. They are pure so the
 * wording and the money maths can be checked without a device.
 */

export type ListingStatus = "draft" | "review" | "published" | "expired" | "withdrawn" | "rejected";

export const LISTING_STATUS_LABELS: Record<ListingStatus, string> = {
  draft: "Draft",
  review: "In review",
  published: "Published",
  expired: "Expired",
  withdrawn: "Withdrawn",
  rejected: "Rejected",
};

export function listingStatusLabel(status: ListingStatus): string {
  return LISTING_STATUS_LABELS[status] ?? "Draft";
}

export const listingBadgeTone: Record<ListingStatus, "primary" | "success" | "promo" | "info"> = {
  draft: "primary", review: "info", published: "success", expired: "promo", withdrawn: "promo", rejected: "promo",
};

/** Naira amounts are held in minor units, so ₦150,000 is 15000000. */
export function formatNaira(minorUnits: number | undefined): string {
  if (minorUnits === undefined || !Number.isSafeInteger(minorUnits) || minorUnits < 0) return "—";
  const amount = BigInt(minorUnits);
  const fraction = amount % BigInt(100);
  return `₦${(amount / BigInt(100)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${fraction ? `.${String(fraction).padStart(2, "0").replace(/0$/, "")}` : ""}`;
}

export function formatRent(minorUnits: number | undefined, period: "monthly" | "annual" | undefined): string {
  if (minorUnits === undefined) return "Rent not set";
  if (period === "annual") return `${formatNaira(minorUnits)} a year`;
  if (period === "monthly") return `${formatNaira(minorUnits)} a month`;
  return formatNaira(minorUnits);
}

/** Reads what a lister typed into the rent field and returns minor units. */
export function parseRentToMinorUnits(input: string): number | undefined {
  const match = /^(?:₦\s*|NGN\s*)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\s*(k|m|million)?$/i.exec(input.trim());
  if (!match) return undefined;
  const [whole, decimal = ""] = match[1]!.replaceAll(",", "").split(".");
  const multiplier = !match[2] ? BigInt(1) : match[2].toLowerCase() === "k" ? BigInt(1000) : BigInt(1000000);
  const amount = (BigInt(whole!) * BigInt(100) + BigInt(decimal.padEnd(2, "0"))) * multiplier;
  return amount > BigInt(0) && amount <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(amount) : undefined;
}

export function formatMinorUnitsForInput(minorUnits: number | undefined): string {
  if (minorUnits === undefined) return "";
  if (!Number.isSafeInteger(minorUnits) || minorUnits < 0) return "";
  const amount = BigInt(minorUnits);
  const fraction = amount % BigInt(100);
  return `${amount / BigInt(100)}${fraction ? `.${String(fraction).padStart(2, "0").replace(/0$/, "")}` : ""}`;
}

export function formatAvailability(availabilityDate: string | undefined): string {
  if (!availabilityDate) return "Availability not set";
  const parsed = new Date(`${availabilityDate}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return availabilityDate;
  return parsed.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function feeCadenceLabel(cadence: "one_time" | "monthly" | "annual" | "unknown"): string {
  if (cadence === "one_time") return "One-off";
  if (cadence === "monthly") return "Monthly";
  if (cadence === "annual") return "Yearly";
  return "Not stated";
}

export function mediaClassificationLabel(classification: "interior" | "walkthrough" | "exterior" | "surroundings"): string {
  if (classification === "interior") return "Interior";
  if (classification === "walkthrough") return "Walkthrough";
  if (classification === "exterior") return "Exterior";
  return "Surroundings";
}

export function mediaStatusLabel(status: "private_draft" | "approved" | "rejected" | "removed"): string {
  if (status === "approved") return "Published";
  if (status === "rejected") return "Not approved";
  if (status === "removed") return "Removed";
  return "Private draft";
}

export function missingFieldCountLabel(count: number): string {
  if (count === 0) return "Ready to review";
  if (count === 1) return "1 detail left";
  return `${count} details left`;
}

/** Turns a domain missing-field label into the sentence the lister reads. */
export function missingFieldSentence(field: string): string {
  switch (field) {
    case "lister role":
      return "Say whether you are moving out, the landlord or an agent.";
    case "canonical location":
      return "Pin the property so matches can be measured. The exact location stays private.";
    case "apartment type":
      return "Add the apartment type, for example 2 bedroom flat.";
    case "rent and period":
      return "Add the rent and whether it is monthly or yearly.";
    case "rent periods due upfront":
      case "rent payment period":
      return "Say how many rent periods are included in Total package.";
    case "cost breakdown review":
      return "Review and confirm the itemised Total package and charges paid separately.";
    case "associated fees":
      return "Add any other fees, or confirm there are none.";
    case "availability date":
      return "Set the date the apartment becomes available.";
    case "safe area label":
      return "Give the neighbourhood or district to show publicly.";
    case "interior photo or walkthrough":
      return "Add an interior photo or a walkthrough video.";
    case "exterior or surroundings media":
      return "Add an exterior photo or the surrounding area.";
    default:
      return field;
  }
}

export function isValidAvailabilityDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** A short, human date for the "saved" line on a listing card. */
export function relativeSavedLabel(updatedAt: string): string {
  const parsed = Date.parse(updatedAt);
  if (Number.isNaN(parsed)) return "Saved";
  const minutes = Math.round((Date.now() - parsed) / 60_000);
  if (minutes < 1) return "Saved just now";
  if (minutes < 60) return `Saved ${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Saved ${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `Saved ${days} d ago`;
  return `Saved ${new Date(parsed).toLocaleDateString("en-NG", { day: "numeric", month: "short" })}`;
}
