/** Nigerian naira amounts arrive from the backend in minor units (kobo). */
export function formatNairaMinorUnits(minorUnits: number | null | undefined): string | null {
  if (minorUnits === null || minorUnits === undefined || !Number.isFinite(minorUnits)) return null;
  return `\u20a6${(minorUnits / 100).toLocaleString("en-NG", { minimumFractionDigits: minorUnits % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

export function formatRentPeriod(period: string | null | undefined): string {
  if (period === "annual") return "a year";
  if (period === "monthly") return "a month";
  return "";
}

export function formatHomesStatus(status: string): string {
  switch (status) {
    case "draft":
      return "Draft";
    case "review":
      return "In review";
    case "published":
      return "Published";
    case "active":
      return "Active";
    case "paused":
      return "Paused";
    case "expired":
      return "Expired";
    case "deleted":
      return "Deleted";
    case "completed":
      return "Completed";
    case "withdrawn":
      return "Withdrawn";
    case "rejected":
      return "Rejected";
    case "eligible":
      return "Available";
    case "interested":
      return "Interest sent";
    case "declined":
      return "Declined";
    case "introduced":
      return "Introduced";
    case "stale":
      return "Out of date";
    case "expressed":
      return "Interest sent";
    case "withdrawn_interest":
      return "Withdrawn";
    case "consented":
      return "Consent given";
    case "pending":
      return "Waiting";
    default:
      return status.charAt(0).toUpperCase() + status.slice(1);
  }
}

/** Distance in matches is straight-line evidence unless a route provider filled it in. */
export function formatDistance(distanceKm: number | null, evidenceType: string | null): string | null {
  if (distanceKm === null || !Number.isFinite(distanceKm)) return null;
  const value = distanceKm < 10 ? Number(distanceKm.toFixed(1)) : Math.round(distanceKm);
  return `${value} km ${evidenceType === "great_circle" ? "away" : "route"}`;
}
