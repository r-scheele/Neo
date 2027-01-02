import type { AppDatabase } from "../shared/db";
import { formatNaira } from "./homes-costs";
import { extractHomesFollowUpDemandCriteria } from "./homes-language";
import { publicHomesApartmentReference, publicHomesAreaLabel } from "./homes-listings";
import { findHomesRequestedListings } from "./homes-matching";
import { getHomesMobilePublishedListing } from "./mobile-listings/service";

// This is the public browse operation only. No participant, private search or contact is created.
export async function publicHousingSearch(db: AppDatabase, tenantId: string | undefined, body: string, now: string) {
  const { criteria, budgetQuestion, moveDateNeedsClarification } = extractHomesFollowUpDemandCriteria(body, now);
  // A comma-separated request can name the neighbourhood as “Tanke only”.
  criteria.areaLabel ??= body.match(/,\s*([A-Za-z][A-Za-z .'-]{1,60}?)\s+only\s*(?=,|[.!?]?$)/i)?.[1];
  const area = publicHomesAreaLabel(criteria.areaLabel);
  if (!area) return "For a home search, send the type of home and neighbourhood together. Leave out the exact address.";
  if (!tenantId) return `I can’t check rentals around ${area} here yet. I haven’t saved this home search.`;
  if (budgetQuestion || moveDateNeedsClarification || criteria.hardRequirements || criteria.preferences) {
    return "For a home search, send the home type, neighbourhood and rent limit with the period, for example ₦500k a year.";
  }
  const ids = await findHomesRequestedListings(db, { tenantId, criteria: { ...criteria, unresolvedBudgetMinorUnits: undefined }, now, limit: 3 });
  const results: string[] = [];
  for (const listingId of ids) {
    const home = await getHomesMobilePublishedListing(db, { tenantId, listingId });
    if (home?.rentMinorUnits && home.rentPeriod && home.areaLabel && home.apartmentType) {
      results.push(`${publicHomesApartmentReference(listingId)} · ${home.apartmentType}, ${home.areaLabel} · ${formatNaira(home.rentMinorUnits)} ${home.rentPeriod}`);
    }
  }
  return results.length ? `Home search results for ${area}:\n${results.join("\n")}\nRent only. Send the full search with a monthly or yearly rent limit to narrow it down.`
    : `I found no published rentals matching that home search around ${area}. Try another neighbourhood or rent limit.`;
}
