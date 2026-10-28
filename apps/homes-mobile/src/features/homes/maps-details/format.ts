import type { HomesAmenityCategory, HomesRouteDistanceEstimate, HomesTravelMode } from "./types";

export function homesFormatDistanceKm(distanceKm: number | null): string {
  if (distanceKm === null || !Number.isFinite(distanceKm)) return "Unknown";
  if (distanceKm < 1) return `${Math.round(distanceKm * 1000)} m`;
  if (distanceKm < 10) return `${distanceKm.toFixed(1)} km`;
  return `${Math.round(distanceKm)} km`;
}

export function homesFormatDuration(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes)) return "Unknown";
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest === 0 ? `${hours} hr` : `${hours} hr ${rest} min`;
}

export function homesTravelModeLabel(mode: HomesTravelMode): string {
  if (mode === "driving") return "Driving";
  if (mode === "walking") return "Walking";
  return "Transit";
}

export function homesAmenityCategoryLabel(category: HomesAmenityCategory): string {
  switch (category) {
    case "healthcare": return "Health";
    case "groceries": return "Groceries";
    case "education": return "Education";
    case "finance": return "Money";
    case "dining": return "Food";
    case "transit_fuel": return "Transport";
    case "civic_worship": return "Community";
    case "green_space": return "Green space";
  }
}

/**
 * The line a screen shows for a route. It always names the provider, because
 * the number came from that provider and not from the app.
 */
export function homesRouteSummary(estimate: HomesRouteDistanceEstimate): string {
  if (estimate.status !== "ok") {
    if (estimate.status === "missing_coordinates") return "No route yet: a reference point or the property point is missing.";
    if (estimate.status === "provider_error") return estimate.reason ?? "The routing provider could not answer.";
    return estimate.reason ?? "This travel mode is not available right now.";
  }
  const distance = homesFormatDistanceKm(estimate.routeDistanceKm);
  const duration = homesFormatDuration(estimate.durationMinutes);
  return `${distance} by ${homesTravelModeLabel(estimate.travelMode).toLowerCase()}, about ${duration}.`;
}

export function homesFormatNaira(minorUnits: number): string {
  if (!Number.isFinite(minorUnits)) return "₦0";
  return `₦${(minorUnits / 100).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

export function homesFormatObservedAt(value: string | null): string {
  if (!value) return "Not observed yet";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return "Not observed yet";
  return `Observed ${new Date(parsed).toLocaleString("en-NG", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`;
}
