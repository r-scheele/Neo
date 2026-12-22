import { neoBrand } from "../shared/brand";
import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../shared/db";
import { extractHomesFollowUpDemandCriteria, homesDateClarification } from "./homes-language";
import { extractRentalCosts, legacyRentalCostEntry, listRentalFeeTypes, parseRentalAmount, validateRentalCostDraft, type RentalCostsInput } from "./homes-rental-costs";
import { getHomesListingOwned, updateHomesListingDetails, type HomesListing, type HomesListingScope } from "./homes-listings";
import { publicHomesAreaLabel } from "./homes-listings";

/** The original forward and proposed costs stay in the existing private, resumable cost draft. */
export async function captureHomesListingDescription(db: AppDatabase, scope: HomesListingScope & { description: string; sourceEventId: string; traceId: string; now: string; occurredAt?: string }): Promise<{ listing: HomesListing; dateQuestion?: string }> {
  return db.transaction(async tx => {
    const owned = await tx.queryOne("SELECT id FROM homes_listings WHERE id=$1 AND tenant_id=$2 AND owner_participant_id=$3 AND conversation_identity=$4 FOR UPDATE", [scope.listingId, scope.tenantId, scope.ownerParticipantId, scope.conversationIdentity]);
    if (!owned) throw new Error("This listing is not available in your account.");
    const listing = await getHomesListingOwned(tx, scope);
    const prior = await tx.queryOne("SELECT id FROM homes_listing_events WHERE tenant_id=$1 AND listing_id=$2 AND source_event_id=$3 AND event_type='listing_description_captured'", [scope.tenantId, listing.id, scope.sourceEventId]);
    const captured = extractHomesFollowUpDemandCriteria(scope.description, scope.occurredAt ?? scope.now);
    const mentionsAvailability = /\b(?:available|availability|vacant)\b/i.test(scope.description);
    const dateQuestion = !listing.availabilityDate && mentionsAvailability
      ? homesDateClarification(captured.moveDateNeedsClarification, "availability") : undefined;
    if (prior) return { listing, dateQuestion };
    const extraction = extractRentalCosts(scope.description, await listRentalFeeTypes(tx));
    const facts = captured.criteria;
    const currentDraft = await tx.queryOne<{ input_json: string }>("SELECT input_json FROM homes_rental_cost_drafts WHERE tenant_id=$1 AND listing_id=$2 AND owner_participant_id=$3", [scope.tenantId, listing.id, scope.ownerParticipantId]);
    const previous: RentalCostsInput = { ...(await legacyRentalCostEntry(tx, scope)).input, rentPeriods: listing.rentPeriodsDueUpfront ?? 0, ...(currentDraft ? JSON.parse(currentDraft.input_json) : {}) };
    const originalDescription = [previous.originalDescription, scope.description].filter(Boolean).join("\n\n");
    if (originalDescription.length > 12000) throw new Error(`This private listing description is full. Review its saved details in the ${neoBrand("neo").name} app before adding more.`);
    const charges = [...(previous.charges ?? [])];
    for (const charge of extraction.input.charges ?? []) {
      const index = charges.findIndex(saved => saved.feeTypeId === charge.feeTypeId);
      if (index < 0) charges.push(charge);
      else charges[index] = charge;
    }
    const costs = { ...previous, ...extraction.input, charges, originalDescription };
    validateRentalCostDraft(costs);
    await tx.execute(`INSERT INTO homes_rental_cost_drafts(tenant_id,listing_id,owner_participant_id,input_json,updated_at) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(tenant_id,listing_id) DO UPDATE SET input_json=EXCLUDED.input_json,updated_at=EXCLUDED.updated_at`, [scope.tenantId, listing.id, scope.ownerParticipantId, JSON.stringify(costs), scope.now]);
    let rentMinorUnits: number | undefined;
    if (extraction.input.rent && extraction.input.rentPeriod) {
      try { rentMinorUnits = parseRentalAmount(extraction.input.rent, "Rent", false); } catch { /* An unclear rent remains in the private cost draft for clarification. */ }
    }
    const details = {
      ...(!listing.rentMinorUnits && rentMinorUnits && extraction.input.rentPeriod ? { rentMinorUnits, rentPeriod: extraction.input.rentPeriod } : {}),
      ...(!listing.apartmentType && (facts.apartmentType ?? extraction.apartmentType) ? { apartmentType: facts.apartmentType ?? extraction.apartmentType } : {}),
      ...(!listing.areaLabel && (extraction.publicAreaLabel ?? publicHomesAreaLabel(facts.areaLabel)) ? { areaLabel: extraction.publicAreaLabel ?? publicHomesAreaLabel(facts.areaLabel) } : {}),
      ...(!listing.availabilityDate && mentionsAvailability && facts.moveInStart ? { availabilityDate: facts.moveInStart } : {}),
    };
    const updated = Object.keys(details).length ? await updateHomesListingDetails(tx, { ...scope, ...details, expectedVersion: listing.version, sourceEventId: `${scope.sourceEventId}:details` }) : listing;
    await tx.execute(`INSERT INTO homes_listing_events(id,tenant_id,listing_id,owner_participant_id,actor_id,event_type,from_status,to_status,listing_version,source_event_id,trace_id,metadata_json,created_at)
      VALUES($1,$2,$3,$4,$5,'listing_description_captured',$6,$6,$7,$8,$9,'{}',$10) ON CONFLICT DO NOTHING`, [randomUUID(), scope.tenantId, listing.id, scope.ownerParticipantId, scope.actorId, updated.status, updated.version, scope.sourceEventId, scope.traceId, scope.now]);
    return { listing: updated, dateQuestion };
  });
}
