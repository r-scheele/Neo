import type { AppDatabase } from "../src/shared/db";
import { getHomesListingOwned, type HomesListingScope } from "../src/homes/homes-listings";
import { confirmRentalCostReview, legacyRentalCostEntry, stageRentalCostReview } from "../src/homes/homes-rental-costs";

// Older domain fixtures still exercise legacy entry, then explicitly review their costs.
export async function confirmFixtureRentalCosts(db: AppDatabase, scope: HomesListingScope, now = "2026-08-03T10:04:30.000Z") {
  const listing = await getHomesListingOwned(db, scope);
  if (listing.rentalCosts || !listing.rentMinorUnits || !listing.rentPeriod || !listing.rentPeriodsDueUpfront) return listing;
  const { input } = await legacyRentalCostEntry(db, scope);
  input.charges = input.charges.map(charge => ({ ...charge, refundable: charge.refundable ?? false,
    ...(charge.customName ? { explanation: "Disclosed charge in this synthetic listing fixture." } : {}) }));
  const review = await stageRentalCostReview(db, { ...scope, expectedVersion: listing.version, requestKey: `fixture-costs:${listing.id}:v${listing.version}`, now,
    costs: input });
  await confirmRentalCostReview(db, { ...scope, reviewId: review.id, digest: review.digest, confirmed: true, now });
  return getHomesListingOwned(db, scope);
}
