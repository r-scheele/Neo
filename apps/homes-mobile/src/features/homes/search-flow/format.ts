/**
 * Formatting for the search-flow screens.
 *
 * The handoff writes money, dates and freshness in one style across
 * create, details, review, searches, location, match-detail and the interest
 * screens, so those strings live here once.
 */

import { formatMinorUnitsForInput, formatNaira as formatListingNaira } from "../listings/format";
import type { BudgetData } from "../search-agent/cards";

export function formatNaira(minorUnits: number | null | undefined): string {
  if (minorUnits === null || minorUnits === undefined || !Number.isSafeInteger(minorUnits) || minorUnits < 0) return "Not set";
  return formatListingNaira(minorUnits);
}

export function formatNairaInput(minorUnits: number | null | undefined): string {
  if (minorUnits === null || minorUnits === undefined || !Number.isFinite(minorUnits)) return "";
  return formatMinorUnitsForInput(minorUnits);
}

export function searchBudgetRows(budget?: BudgetData): { label: string; value: string }[] {
  if (budget?.unresolvedBudgetMinorUnits) return [{ label: "Captured budget", value: `${formatNaira(budget.unresolvedBudgetMinorUnits)}, meaning to confirm` }];
  const rows = [];
  const packageLimit = budget?.maxUpfrontMinorUnits ?? (budget?.feeTreatment === "rent_plus_disclosed_fees" ? budget.maxRentMinorUnits : undefined);
  if (packageLimit) rows.push({ label: "Maximum Total package", value: formatNaira(packageLimit) });
  if (budget?.maxRentMinorUnits && budget.feeTreatment !== "rent_plus_disclosed_fees") rows.push({ label: "Maximum rent", value: formatRentLimit(budget.maxRentMinorUnits, budget.maxRentPeriod) });
  return rows.length ? rows : [{ label: "Budget", value: "Not set" }];
}

export function formatDateShort(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return value;
  return new Date(parsed).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/** "21 Oct 2026 – 31 Oct 2026", or whichever end of the window exists. */
export function formatDateRange(start: string | null | undefined, end: string | null | undefined): string | null {
  const from = formatDateShort(start);
  const to = formatDateShort(end);
  if (from && to && from !== to) return `${from} \u2013 ${to}`;
  return from ?? to;
}

export function formatRelativeTime(value: string | null | undefined): string {
  if (!value) return "recently";
  const then = Date.parse(value);
  if (!Number.isFinite(then)) return "recently";
  const minutes = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export function formatMinutes(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "Unknown";
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest === 0 ? `${hours} hr` : `${hours} hr ${rest} min`;
}

/** "annual" / "monthly" next to an amount. */
export function formatRentPeriodWord(period: "monthly" | "annual" | null | undefined): string {
  if (period === "monthly") return "monthly";
  if (period === "annual") return "annual";
  return "";
}

/** The "Rent limit" line on My searches and the review row. */
export function formatRentLimit(
  minorUnits: number | undefined,
  period: "monthly" | "annual" | undefined,
): string {
  if (!minorUnits) return "Missing";
  const word = formatRentPeriodWord(period);
  return `${formatNaira(minorUnits)}${word ? ` ${word}` : ""}`;
}

/** A time-of-day for the interest review window, e.g. "11:21". */
export function formatReviewTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit" });
}

/** The sentences under "Why this matches", built from the backend reason keys. */
export function reasonSentence(reason: string): string {
  switch (reason.toLowerCase()) {
    case "apartment type":
    case "type":
      return "The apartment type matches what you asked for.";
    case "area":
    case "location":
      return "It is in the area you asked for.";
    case "budget":
      return "The rent is within the limit on your search.";
    case "timing":
    case "availability":
    case "move-in":
      return "It becomes available inside your move-in window.";
    case "distance":
      return "It is inside the distance limit on your search.";
    default:
      return `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`;
  }
}

export function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1).replace(/_/g, " ");
}
