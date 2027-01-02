import type { AppDatabase } from "../../shared/db";
import type { RentalCostBreakdown } from "../homes-rental-costs";
import { publicHomesAreaLabel } from "../homes-listings";
import { inspectionBadRequest, inspectionConflict, inspectionNotFound } from "./authorization";
import { inspectionMutation } from "./mutation";
import { boundedText } from "./support";
import type { ResolvedInspectionActor } from "./types";
import { INSPECTION_CHECKS } from "./types";

type ContextListing = { id: string; version: number; owner_participant_id: string; area_label: string | null; apartment_type: string | null; rental_costs_json: string | null };
type ContextArrangement = { listing_id: string; available: boolean; access_note: string; viewing_charge_index: number | null; listing_version: number; version: number };
type ViewingPolicy = { id: string; version: number };
const LISTING_SELECT = "SELECT id,version,owner_participant_id,area_label,apartment_type,rental_costs_json FROM homes_listings";

export async function inspectionListingContext(db: AppDatabase, actor: ResolvedInspectionActor, listingId: string) {
  const listing = await db.queryOne<ContextListing>(
    `${LISTING_SELECT} WHERE tenant_id=$1 AND id=$2 AND status='published' AND (expires_at IS NULL OR expires_at>$3)`, [actor.tenantId, listingId, new Date().toISOString()]);
  if (!listing) throw inspectionNotFound("This apartment is no longer available.");
  const arrangement = await db.queryOne<ContextArrangement>("SELECT * FROM homes_inspection_arrangements WHERE tenant_id=$1 AND listing_id=$2", [actor.tenantId, listingId]);
  return listingContext(actor, listing, arrangement, await viewingPolicies(db));
}

async function viewingPolicies(db: AppDatabase): Promise<ViewingPolicy[]> {
  return await db.query<ViewingPolicy>("SELECT id,version FROM homes_rental_fee_types WHERE inspection_access=TRUE AND active=TRUE");
}

function listingContext(actor: ResolvedInspectionActor, listing: ContextListing, arrangement: ContextArrangement | undefined, policies: ViewingPolicy[]) {
  const costs = listing.rental_costs_json ? JSON.parse(listing.rental_costs_json) as RentalCostBreakdown : undefined;
  const viewingChargeIndices = (costs?.charges ?? []).flatMap((charge,index) => policies.some(policy => policy.id===charge.feeTypeId && policy.version===charge.feePolicyVersion) ? [index] : []);
  const current = !arrangement || arrangement.listing_version === listing.version;
  const charge = !current || arrangement?.viewing_charge_index == null || !viewingChargeIndices.includes(arrangement.viewing_charge_index) ? null : costs?.charges[arrangement.viewing_charge_index] ?? null;
  return { listingId: listing.id, listingVersion: listing.version, apartmentType: listing.apartment_type, area: publicHomesAreaLabel(listing.area_label), checks: INSPECTION_CHECKS,
    isOwner: listing.owner_participant_id === actor.participantId,
    arrangements: arrangement ? { available: arrangement.available && current, version: arrangement.version, current,
      ...(listing.owner_participant_id === actor.participantId ? { accessNote: arrangement.access_note, viewingChargeIndex: arrangement.viewing_charge_index } : {}) } : null,
    disclosedCharges: costs?.charges ?? [], viewingChargeIndices, viewingFee: charge ? { ...charge, amountMinorUnits: charge.amountMinorUnits ?? null,
      dueNowMinorUnits: 0, collectionEnabled: false, reason: charge.inclusion === "included" ? "Already included in Total package. Do not pay it again here." : "Viewing-fee collection needs approved recipient, access, cancellation and refund terms. It does not hire an independent inspector." } : null };
}

export async function listerInspectionArrangements(db: AppDatabase, actor: ResolvedInspectionActor) {
  const listings = await db.query<ContextListing>(`${LISTING_SELECT} WHERE tenant_id=$1 AND owner_participant_id=$2 AND status='published' AND (expires_at IS NULL OR expires_at>$3)`, [actor.tenantId, actor.participantId, new Date().toISOString()]);
  const saved = listings.length ? await db.query<ContextArrangement>("SELECT * FROM homes_inspection_arrangements WHERE tenant_id=$1 AND listing_id=ANY($2::text[])", [actor.tenantId, listings.map(listing => listing.id)]) : [];
  const arrangements = new Map(saved.map(arrangement => [arrangement.listing_id, arrangement]));
  const policies = listings.length ? await viewingPolicies(db) : [];
  const contexts = listings.map(listing => listingContext(actor, listing, arrangements.get(listing.id), policies));
  const appointments = await db.query<{ request_id: string; listing_id: string; starts_at: string; ends_at: string; status: string }>(`SELECT b.request_id,b.listing_id,b.starts_at,b.ends_at,b.status
    FROM homes_inspection_bookings b JOIN homes_listings l ON l.id=b.listing_id AND l.tenant_id=b.tenant_id
    WHERE b.tenant_id=$1 AND l.owner_participant_id=$2 ORDER BY b.starts_at DESC LIMIT 100`, [actor.tenantId, actor.participantId]);
  return { listings: contexts, appointments };
}

export async function saveInspectionArrangement(db: AppDatabase, actor: ResolvedInspectionActor, input: {
  listingId: string; expectedVersion: number; expectedListingVersion: number; available: boolean; accessNote: string;
  viewingChargeIndex: number | null; confirmed: boolean; sourceEventId: string;
}) {
  return inspectionMutation(db, actor, "saveInspectionArrangement", input, async tx => {
    if (input.confirmed !== true || typeof input.available !== "boolean") throw inspectionBadRequest("Review and confirm the inspection arrangements.");
    await tx.queryOne("SELECT id FROM homes_listings WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [actor.tenantId, input.listingId]);
    const context = await inspectionListingContext(tx, actor, input.listingId);
    if (!context.isOwner) throw inspectionNotFound();
    if (context.listingVersion !== input.expectedListingVersion || (context.arrangements?.version ?? 0) !== input.expectedVersion) throw inspectionConflict("The apartment or arrangements changed. Review again.");
    if (input.viewingChargeIndex !== null && (!Number.isSafeInteger(input.viewingChargeIndex) || !context.viewingChargeIndices.includes(input.viewingChargeIndex))) throw inspectionBadRequest("Choose an existing disclosed viewing fee or no viewing fee. Edit rental costs to correct a charge.");
    await tx.execute(`INSERT INTO homes_inspection_arrangements(tenant_id,listing_id,available,access_note,viewing_charge_index,listing_version,version,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,1,$7) ON CONFLICT(tenant_id,listing_id) DO UPDATE SET available=EXCLUDED.available,access_note=EXCLUDED.access_note,
      viewing_charge_index=EXCLUDED.viewing_charge_index,listing_version=EXCLUDED.listing_version,version=homes_inspection_arrangements.version+1,updated_at=EXCLUDED.updated_at`,
      [actor.tenantId, input.listingId, input.available, boundedText(input.accessNote, "Access arrangements", 1000), input.viewingChargeIndex, context.listingVersion, new Date().toISOString()]);
    return inspectionListingContext(tx, actor, input.listingId);
  });
}
