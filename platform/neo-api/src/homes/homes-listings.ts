import { createHash, randomUUID } from "node:crypto";
import { basename, extname } from "node:path";

import type { AppDatabase } from "../shared/db";
import { normalizeNigerianWhatsAppPhone } from "../shared/phone";
import { assertInboundEventNotErased, canonicalParticipantPhoneKeyOf, resolveCanonicalParticipant, withCanonicalParticipantLock, type CanonicalParticipantContext } from "../shared/identity";
import {
  cancelDomainConfirmation,
  claimDomainConfirmation,
  completeDomainConfirmation,
  createDomainConfirmation,
  defineDomainConfirmationRegistration,
  findOpenDomainConfirmation,
} from "../shared/platform/domain-confirmation";
import type { IncomingUploadFile, UploadStorage } from "../shared/uploads";
import type { RentalCostBreakdown, RentalFeeType } from "./homes-rental-costs";
import { formatNaira, homesCostBreakdown } from "./homes-costs";

export type HomesListingStatus = "draft" | "review" | "published" | "expired" | "withdrawn" | "rejected";
export type HomesListingMediaClassification = "interior" | "walkthrough" | "exterior" | "surroundings";
export type HomesListingMediaStatus = "private_draft" | "approved" | "rejected" | "removed";
export const HOMES_MAX_PHOTO_BYTES = 5_000_000;
export const HOMES_MAX_VIDEO_BYTES = 20_000_000;

export type HomesParticipant = {
  id: string;
  tenantId: string;
  canonicalPhone: string;
  createdAt: string;
  updatedAt: string;
};

export type HomesListing = {
  id: string;
  tenantId: string;
  ownerParticipantId: string;
  conversationIdentity: string;
  sourceRouteId: string;
  sourceEventId: string;
  status: HomesListingStatus;
  apartmentType?: string;
  rentMinorUnits?: number;
  currency?: "NGN";
  rentPeriod?: "monthly" | "annual";
  rentPeriodsDueUpfront?: number;
  rentalCosts?: RentalCostBreakdown;
  feesConfirmed: boolean;
  availabilityDate?: string;
  latitude?: number;
  longitude?: number;
  locationSource?: "whatsapp_shared_location" | "whatsapp_pinned_location";
  locationProvenanceEventId?: string;
  areaLabel?: string;
  version: number;
  reviewDigest?: string;
  expiresAt?: string;
  publishedAt?: string;
  withdrawnAt?: string;
  rejectedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type HomesListingFee = {
  id: string;
  listingId: string;
  label: string;
  amountMinorUnits: number;
  currency: "NGN";
  cadence: "one_time" | "monthly" | "annual" | "unknown";
  dueTiming: "upfront" | "later" | "unknown";
  refundable?: boolean;
  periodsDueUpfront?: number;
  sourceEventId: string;
};

export type HomesListingMedia = {
  id: string;
  listingId: string;
  ownerParticipantId: string;
  classification: HomesListingMediaClassification;
  mediaType: "photo" | "video";
  status: HomesListingMediaStatus;
  provider: string;
  providerMediaId: string;
  providerMessageId: string;
  originalName: string;
  contentType: string;
  byteSize: number;
  contentSha256: string;
  storageKey: string;
  createdAt: string;
  approvedAt?: string;
};

export type HomesListingScope = {
  tenantId: string;
  actorId: string;
  ownerParticipantId: string;
  listingId: string;
  conversationIdentity: string;
};

export type HomesListingPublicationPayload = {
  listingId: string;
  ownerParticipantId: string;
  listingVersion: number;
  reviewDigest: string;
};

type ParticipantRow = {
  id: string; tenant_id: string; canonical_phone: string; created_at: string; updated_at: string;
};
type ListingRow = {
  id: string; tenant_id: string; owner_participant_id: string; conversation_identity: string; source_route_id: string; source_event_id: string;
  status: HomesListingStatus; apartment_type: string | null; rent_minor_units: string | number | null; currency: "NGN" | null;
  rent_period: "monthly" | "annual" | null; rent_periods_due_upfront: number | null; fees_confirmed: boolean; availability_date: string | null; latitude: string | number | null;
  longitude: string | number | null; location_source: HomesListing["locationSource"] | null; location_provenance_event_id: string | null;
  rental_costs_json: string | null;
  area_label: string | null; version: number; review_digest: string | null; expires_at: string | null; published_at: string | null;
  withdrawn_at: string | null; rejected_at: string | null; created_at: string; updated_at: string;
};
type FeeRow = { id: string; listing_id: string; label: string; amount_minor_units: string | number; currency: "NGN"; cadence: HomesListingFee["cadence"]; due_timing: HomesListingFee["dueTiming"]; refundable: boolean | null; upfront_periods: number | null; source_event_id: string };
type MediaRow = {
  id: string; listing_id: string; owner_participant_id: string; classification: HomesListingMediaClassification; media_type: "photo" | "video";
  status: HomesListingMediaStatus; provider: string; provider_media_id: string; provider_message_id: string; original_name: string;
  content_type: string; byte_size: number; content_sha256: string; storage_key: string; created_at: string; approved_at: string | null;
};

const HOMES_LISTING_CONFIRMATIONS = defineDomainConfirmationRegistration<"homes", "publish_listing", HomesListingPublicationPayload>({
  schemaVersion: "neo-domain-confirmation-registration-v1",
  domain: "homes",
  actionContractVersion: "neo-homes-listing-actions-v1",
  codecs: {
    publish_listing: {
      payloadSchemaVersion: "neo-homes-listing-publication-v1",
      validate(payload) {
        if (!payload?.listingId?.trim() || !payload.ownerParticipantId?.trim() || !Number.isInteger(payload.listingVersion)
          || payload.listingVersion <= 0 || !/^[a-f0-9]{64}$/.test(payload.reviewDigest)) {
          throw new Error("Homes listing publication requires an exact owner, listing version, and review digest.");
        }
      },
    },
  },
});

/**
 * Finds or creates the Homes participant for a verified number. With a verified
 * canonical context for the same tenant and number, first-party provisioning goes
 * through the canonical resolver, which creates or links the canonical user under the
 * identity lock. Excluded claims (alias conflicts, suspended or erased owners) and
 * tenants outside the first-party set stay domain-only and never create a user.
 * A WhatsApp turn passes its inbox event as inboundEventId: a domain-only participant is then
 * found or created under the canonical participant lock erasure takes, after a look at that
 * event, so a message erased mid-turn never enrols its number again.
 */
export async function getOrCreateHomesParticipant(
  db: AppDatabase,
  input: { tenantId: string; phoneNumber: string; now?: string; canonical?: CanonicalParticipantContext; inboundEventId?: string },
): Promise<HomesParticipant> {
  const tenantId = required(input.tenantId, "Homes tenant");
  const canonicalPhone = normalizeNigerianWhatsAppPhone(input.phoneNumber);
  const canonical = input.canonical;
  if (canonical && canonical.domain === "homes" && canonical.tenantId === tenantId && canonical.claim.kind === "verified_entry"
    && normalizeNigerianWhatsAppPhone(canonical.phoneNumber) === canonicalPhone) {
    const resolved = await resolveCanonicalParticipant(db, canonical);
    if (resolved?.participantId) {
      const linked = await db.queryOne<ParticipantRow>("SELECT * FROM homes_participants WHERE id = $1 AND tenant_id = $2", [resolved.participantId, tenantId]);
      if (linked) return mapParticipant(linked);
    }
  }
  const inboundEventId = input.inboundEventId;
  if (inboundEventId && canonicalParticipantPhoneKeyOf(canonicalPhone)) {
    return await withCanonicalParticipantLock(db, canonicalPhone, async (transaction) => {
      await assertInboundEventNotErased(transaction, inboundEventId);
      return await findOrInsertHomesParticipant(transaction, tenantId, canonicalPhone, input.now);
    });
  }
  if (inboundEventId) await assertInboundEventNotErased(db, inboundEventId);
  return await findOrInsertHomesParticipant(db, tenantId, canonicalPhone, input.now);
}

async function findOrInsertHomesParticipant(db: AppDatabase, tenantId: string, canonicalPhone: string, at?: string): Promise<HomesParticipant> {
  const existing = await db.queryOne<ParticipantRow>(
    "SELECT * FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2",
    [tenantId, canonicalPhone],
  );
  if (existing) return mapParticipant(existing);
  const now = at ?? new Date().toISOString();
  try {
    await db.execute(
      `INSERT INTO homes_participants (id, tenant_id, canonical_phone, source_channel, created_at, updated_at)
       VALUES ($1, $2, $3, 'whatsapp', $4, $5)`,
      [randomUUID(), tenantId, canonicalPhone, now, now],
    );
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  const row = await db.queryOne<ParticipantRow>(
    "SELECT * FROM homes_participants WHERE tenant_id = $1 AND canonical_phone = $2",
    [tenantId, canonicalPhone],
  );
  if (!row) throw new Error("Homes participant creation did not converge.");
  return mapParticipant(row);
}

export async function createOrResumeHomesListingDraft(
  db: AppDatabase,
  input: {
    tenantId: string;
    actorId: string;
    phoneNumber: string;
    conversationIdentity: string;
    sourceRouteId: string;
    sourceEventId: string;
    traceId: string;
    now?: string;
    canonical?: CanonicalParticipantContext;
    inboundEventId?: string;
  },
): Promise<{ participant: HomesParticipant; listing: HomesListing; created: boolean }> {
  const participant = await getOrCreateHomesParticipant(db, input);
  const existing = await findOpenHomesListing(db, {
    tenantId: input.tenantId,
    ownerParticipantId: participant.id,
    conversationIdentity: input.conversationIdentity,
  });
  if (existing) return { participant, listing: existing, created: false };
  const now = input.now ?? new Date().toISOString();
  const id = randomUUID();
  let created = false;
  try {
    await db.transaction(async (transaction) => {
      await transaction.execute(
        `INSERT INTO homes_listings (
          id, tenant_id, owner_participant_id, conversation_identity, source_route_id, source_event_id, status,
          version, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'draft', 1, $7, $8)`,
        [id, input.tenantId, participant.id, input.conversationIdentity, input.sourceRouteId, input.sourceEventId, now, now],
      );
      await recordListingEvent(transaction, {
        tenantId: input.tenantId, listingId: id, ownerParticipantId: participant.id, actorId: input.actorId,
        eventType: "listing_draft_created", toStatus: "draft", listingVersion: 1, sourceEventId: input.sourceEventId,
        traceId: input.traceId, metadata: { sourceRouteId: input.sourceRouteId }, now,
      });
      created = true;
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
  const listing = await findOpenHomesListing(db, {
    tenantId: input.tenantId,
    ownerParticipantId: participant.id,
    conversationIdentity: input.conversationIdentity,
  });
  if (!listing) throw new Error("Homes listing draft creation did not converge.");
  return { participant, listing, created };
}

export async function findOpenHomesListing(
  db: AppDatabase,
  input: { tenantId: string; ownerParticipantId: string; conversationIdentity: string },
): Promise<HomesListing | undefined> {
  const row = await db.queryOne<ListingRow>(
    `SELECT * FROM homes_listings
     WHERE tenant_id = $1 AND owner_participant_id = $2 AND conversation_identity = $3 AND status IN ('draft', 'review')
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [input.tenantId, input.ownerParticipantId, input.conversationIdentity],
  );
  return row ? mapListing(row) : undefined;
}

export async function findCurrentHomesListing(
  db: AppDatabase,
  input: { tenantId: string; ownerParticipantId: string; conversationIdentity: string },
): Promise<HomesListing | undefined> {
  const row = await db.queryOne<ListingRow>(
    `SELECT * FROM homes_listings
     WHERE tenant_id = $1 AND owner_participant_id = $2 AND conversation_identity = $3 AND status IN ('draft', 'review', 'published')
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [input.tenantId, input.ownerParticipantId, input.conversationIdentity],
  );
  return row ? mapListing(row) : undefined;
}

export async function getHomesListingOwned(db: AppDatabase, scope: HomesListingScope): Promise<HomesListing> {
  const row = await db.queryOne<ListingRow>(
    `SELECT * FROM homes_listings
     WHERE id = $1 AND tenant_id = $2 AND owner_participant_id = $3 AND conversation_identity = $4`,
    [scope.listingId, scope.tenantId, scope.ownerParticipantId, scope.conversationIdentity],
  );
  if (!row) throw new Error("Homes listing is not available in this owner, tenant, and conversation scope.");
  return mapListing(row);
}

export async function setHomesListingLocation(
  db: AppDatabase,
  input: HomesListingScope & {
    expectedVersion: number;
    latitude: number;
    longitude: number;
    source: "whatsapp_shared_location" | "whatsapp_pinned_location";
    sourceEventId: string;
    traceId: string;
    now?: string;
  },
): Promise<HomesListing> {
  if (!Number.isFinite(input.latitude) || input.latitude < -90 || input.latitude > 90
    || !Number.isFinite(input.longitude) || input.longitude < -180 || input.longitude > 180) {
    throw new Error("Homes canonical location requires valid latitude and longitude.");
  }
  return await mutateDraft(db, input, "location_recorded", async (transaction, listing, now) => {
    await transaction.execute(
      `UPDATE homes_listings SET latitude = $1, longitude = $2, location_source = $3,
       location_provenance_event_id = $4, status = 'draft', review_digest = NULL, version = version + 1, updated_at = $5 WHERE id = $6`,
      [input.latitude, input.longitude, input.source, input.sourceEventId, now, listing.id],
    );
    return { locationCaptured: true, locationSource: input.source };
  });
}

export async function updateHomesListingDetails(
  db: AppDatabase,
  input: HomesListingScope & {
    expectedVersion: number;
    sourceEventId: string;
    traceId: string;
    apartmentType?: string;
    rentMinorUnits?: number;
    rentPeriod?: "monthly" | "annual";
    rentPeriodsDueUpfront?: number;
    availabilityDate?: string;
    areaLabel?: string;
    feesConfirmed?: boolean;
    now?: string;
  },
): Promise<HomesListing> {
  if (input.rentMinorUnits !== undefined && (!Number.isSafeInteger(input.rentMinorUnits) || input.rentMinorUnits <= 0)) {
    throw new Error("Homes rent must be a positive integer in minor units.");
  }
  if (input.rentMinorUnits !== undefined && !input.rentPeriod) throw new Error("Homes rent period is required with rent.");
  if (input.rentPeriodsDueUpfront !== undefined && (!Number.isSafeInteger(input.rentPeriodsDueUpfront) || input.rentPeriodsDueUpfront < 0 || input.rentPeriodsDueUpfront > 24)) throw new Error("Homes rent payment periods must be between 0 and 24; zero means unknown.");
  if (input.availabilityDate !== undefined) validDate(input.availabilityDate, "Homes availability date");
  if (input.apartmentType !== undefined) boundedText(input.apartmentType, "Apartment type", 120);
  if (input.areaLabel !== undefined) {
    boundedText(input.areaLabel, "Area label", 160);
    if (looksLikeExactStreetAddress(input.areaLabel)) {
      throw new Error("Homes public area must be a neighbourhood or district, not an exact street address.");
    }
  }
  const fields = [input.apartmentType, input.rentMinorUnits, input.rentPeriodsDueUpfront, input.availabilityDate, input.areaLabel, input.feesConfirmed]
    .filter((value) => value !== undefined);
  if (fields.length === 0) throw new Error("Homes listing update requires at least one supplied field.");
  return await mutateDraft(db, input, "listing_details_updated", async (transaction, listing, now) => {
    await transaction.execute(
      `UPDATE homes_listings SET
        apartment_type = CASE WHEN $1 THEN $2 ELSE apartment_type END,
        rent_minor_units = CASE WHEN $3 THEN $4 ELSE rent_minor_units END,
        currency = CASE WHEN $3 THEN 'NGN' ELSE currency END,
        rent_period = CASE WHEN $3 THEN $5 ELSE rent_period END,
        rent_periods_due_upfront = CASE WHEN $14 THEN $15 WHEN $3 AND rent_period IS DISTINCT FROM $5 THEN NULL ELSE rent_periods_due_upfront END,
        availability_date = CASE WHEN $6 THEN $7 ELSE availability_date END,
        area_label = CASE WHEN $8 THEN $9 ELSE area_label END,
        fees_confirmed = CASE WHEN $10 THEN $11 ELSE fees_confirmed END,
        status = 'draft', review_digest = NULL, version = version + 1, updated_at = $12
       WHERE id = $13`,
      [input.apartmentType !== undefined, input.apartmentType ?? null,
        input.rentMinorUnits !== undefined, input.rentMinorUnits ?? null, input.rentPeriod ?? null,
        input.availabilityDate !== undefined, input.availabilityDate ?? null,
        input.areaLabel !== undefined, input.areaLabel ?? null,
        input.feesConfirmed !== undefined, input.feesConfirmed ?? false,
        now, listing.id, input.rentPeriodsDueUpfront !== undefined, input.rentPeriodsDueUpfront ?? null],
    );
    return {
      apartmentTypeChanged: input.apartmentType !== undefined,
      rentChanged: input.rentMinorUnits !== undefined,
      availabilityChanged: input.availabilityDate !== undefined,
      areaLabelChanged: input.areaLabel !== undefined,
      feesConfirmed: input.feesConfirmed,
    };
  });
}

export async function replaceHomesListingFee(
  db: AppDatabase,
  input: HomesListingScope & {
    expectedVersion: number;
    label: string;
    amountMinorUnits: number;
    removeIfZero?: boolean;
    feeTypes?: readonly RentalFeeType[];
    cadence: HomesListingFee["cadence"];
    dueTiming?: HomesListingFee["dueTiming"];
    refundable?: boolean;
    periodsDueUpfront?: number;
    sourceEventId: string;
    traceId: string;
    now?: string;
  },
): Promise<HomesListing> {
  const label = boundedText(input.label, "Homes fee label", 100);
  if (!Number.isSafeInteger(input.amountMinorUnits) || input.amountMinorUnits < 0) throw new Error("Homes fee must be a non-negative integer in minor units.");
  if (!["one_time", "monthly", "annual", "unknown"].includes(input.cadence) || (input.dueTiming !== undefined && !["upfront", "later", "unknown"].includes(input.dueTiming)) || (input.refundable !== undefined && typeof input.refundable !== "boolean")) throw new Error("Homes fee timing and refundability are invalid.");
  if (input.periodsDueUpfront !== undefined && (!Number.isSafeInteger(input.periodsDueUpfront) || input.periodsDueUpfront < 0 || input.periodsDueUpfront > 24)) throw new Error("Homes included fee periods must be between 0 and 24.");
  return await mutateDraft(db, input, "listing_fee_replaced", async (transaction, listing, now) => {
    const currentFees = await listHomesListingFees(transaction, input);
    const removesFee = input.removeIfZero && input.amountMinorUnits === 0;
    if (removesFee) {
      const key = homesFeeKey(label, input.feeTypes);
      for (const fee of currentFees.filter((fee) => homesFeeKey(fee.label, input.feeTypes) === key)) {
        await transaction.execute("DELETE FROM homes_listing_fees WHERE id = $1 AND tenant_id = $2 AND listing_id = $3", [fee.id, input.tenantId, listing.id]);
      }
    } else {
      const nextFees = [...currentFees.filter((fee) => fee.label !== label), { ...input, label, dueTiming: input.dueTiming ?? "unknown" }];
      if (homesCostBreakdown({ ...listing, feesConfirmed: false }, nextFees).lines.join("\n").length > 400) throw new Error("Homes fee detail exceeds the safe WhatsApp review size. This listing must stay private until a fuller review is available.");
      await transaction.execute(
        `INSERT INTO homes_listing_fees (
           id, tenant_id, listing_id, owner_participant_id, label, amount_minor_units, currency, cadence, due_timing, refundable, upfront_periods, source_event_id, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'NGN', $7, $11, $12, $13, $8, $9, $10)
         ON CONFLICT (tenant_id, listing_id, label) DO UPDATE SET
           amount_minor_units = EXCLUDED.amount_minor_units, cadence = EXCLUDED.cadence,
           due_timing = EXCLUDED.due_timing, refundable = EXCLUDED.refundable, upfront_periods = EXCLUDED.upfront_periods,
           source_event_id = EXCLUDED.source_event_id, updated_at = EXCLUDED.updated_at`,
        [randomUUID(), input.tenantId, listing.id, input.ownerParticipantId, label, input.amountMinorUnits, input.cadence, input.sourceEventId, now, now, input.dueTiming ?? "unknown", input.refundable ?? null, input.periodsDueUpfront ?? null],
      );
    }
    await transaction.execute(
      "UPDATE homes_listings SET fees_confirmed = $3, status = 'draft', review_digest = NULL, version = version + 1, updated_at = $1 WHERE id = $2",
      [now, listing.id, false],
    );
    return { feeLabel: label, answers: formatNaira(input.amountMinorUnits), amountRecorded: !removesFee, cadence: input.cadence };
  });
}

export async function addHomesListingMedia(
  db: AppDatabase,
  storage: UploadStorage,
  input: HomesListingScope & {
    expectedVersion: number;
    classification: HomesListingMediaClassification;
    provider: string;
    providerMediaId: string;
    providerMessageId: string;
    sourceEventId: string;
    traceId: string;
    file: IncomingUploadFile;
    now?: string;
  },
): Promise<{ listing: HomesListing; media: HomesListingMedia; duplicate: boolean }> {
  const existing = await db.queryOne<MediaRow>(
    "SELECT * FROM homes_listing_media WHERE tenant_id = $1 AND provider = $2 AND provider_media_id = $3",
    [input.tenantId, input.provider, input.providerMediaId],
  );
  if (existing) {
    if (existing.listing_id !== input.listingId || existing.owner_participant_id !== input.ownerParticipantId) {
      throw new Error("Homes media is already bound to a different owner or listing.");
    }
    return { listing: await getHomesListingOwned(db, input), media: mapMedia(existing), duplicate: true };
  }
  const validated = validateHomesMedia(input.file);
  const id = randomUUID();
  const storageKey = `homes/${safePathPart(input.tenantId)}/listings/${input.listingId}/${id}${validated.extension}`;
  // Recorded before it is stored: a store that fails may still arrive. No cleanup takes the record in the first minute.
  await db.execute("INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) VALUES ($1,$2,$3,$4)", [storageKey, input.tenantId, id, new Date(Date.now() + 60_000).toISOString()]);
  await storage.put(storageKey, { contentType: validated.contentType, data: input.file.data });
  try {
    const listing = await mutateDraft(db, input, "listing_media_added", async (transaction, current, now) => {
      const kept = await transaction.execute("DELETE FROM homes_media_cleanup WHERE storage_key=$1", [storageKey]);
      if (kept.changes !== 1) throw new Error("The upload took too long. Send the file again.");
      await transaction.execute(
        `INSERT INTO homes_listing_media (
          id, tenant_id, listing_id, owner_participant_id, classification, media_type, status, provider,
          provider_media_id, provider_message_id, source_event_id, original_name, content_type, byte_size,
          content_sha256, storage_key, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'private_draft', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
        [id, input.tenantId, current.id, input.ownerParticipantId, input.classification, validated.mediaType, input.provider,
          input.providerMediaId, input.providerMessageId, input.sourceEventId, validated.originalName, validated.contentType,
          input.file.data.byteLength, validated.sha256, storageKey, now],
      );
      await transaction.execute(
        "UPDATE homes_listings SET status = 'draft', review_digest = NULL, version = version + 1, updated_at = $1 WHERE id = $2",
        [now, current.id],
      );
      return { classification: input.classification, mediaType: validated.mediaType, private: true };
    });
    const media = await db.queryOne<MediaRow>("SELECT * FROM homes_listing_media WHERE id = $1", [id]);
    if (!media) throw new Error("Homes media persistence did not complete.");
    return { listing, media: mapMedia(media), duplicate: false };
  } catch (error) {
    await storage.remove(storageKey).then(() => db.execute("DELETE FROM homes_media_cleanup WHERE storage_key=$1", [storageKey])).catch(() => undefined);
    throw error;
  }
}

export async function listHomesListingFees(db: AppDatabase, scope: HomesListingScope): Promise<HomesListingFee[]> {
  await getHomesListingOwned(db, scope);
  const rows = await db.query<FeeRow>(
    "SELECT id, listing_id, label, amount_minor_units, currency, cadence, due_timing, refundable, upfront_periods, source_event_id FROM homes_listing_fees WHERE tenant_id = $1 AND listing_id = $2 AND owner_participant_id = $3 ORDER BY label, id",
    [scope.tenantId, scope.listingId, scope.ownerParticipantId],
  );
  return rows.map(mapFee);
}

/** Fees for several listings in one read, each list in the order listHomesListingFees returns. */
export async function listHomesFeesByListing(db: AppDatabase, tenantId: string, listingIds: string[]): Promise<Map<string, HomesListingFee[]>> {
  const rows = await db.query<FeeRow>(
    `SELECT f.id, f.listing_id, f.label, f.amount_minor_units, f.currency, f.cadence, f.due_timing, f.refundable, f.upfront_periods, f.source_event_id
     FROM homes_listing_fees f JOIN homes_listings l ON l.id = f.listing_id AND l.tenant_id = f.tenant_id AND l.owner_participant_id = f.owner_participant_id
     WHERE f.tenant_id = $1 AND f.listing_id = ANY($2) ORDER BY f.label, f.id`,
    [tenantId, listingIds],
  );
  const fees = new Map<string, HomesListingFee[]>();
  for (const row of rows) {
    const list = fees.get(row.listing_id);
    if (list) list.push(mapFee(row)); else fees.set(row.listing_id, [mapFee(row)]);
  }
  return fees;
}

export async function listHomesListingMedia(
  db: AppDatabase,
  scope: HomesListingScope,
  status?: HomesListingMediaStatus,
): Promise<HomesListingMedia[]> {
  await getHomesListingOwned(db, scope);
  const rows = await db.query<MediaRow>(
    `SELECT * FROM homes_listing_media
     WHERE tenant_id = $1 AND listing_id = $2 AND owner_participant_id = $3 AND ($4::text IS NULL OR status = $4)
     ORDER BY created_at, id`,
    [scope.tenantId, scope.listingId, scope.ownerParticipantId, status ?? null],
  );
  return rows.map(mapMedia);
}

export async function homesListingRelationshipConfirmed(db: AppDatabase, scope: HomesListingScope): Promise<boolean> {
  return Boolean(await db.queryOne(`SELECT listing_id FROM homes_mobile_listing_profiles WHERE tenant_id=$1 AND listing_id=$2 AND owner_participant_id=$3
    UNION ALL SELECT listing_id FROM homes_mover_declarations WHERE tenant_id=$1 AND listing_id=$2 AND participant_id=$3 AND status IN ('declared','verified') LIMIT 1`, [scope.tenantId, scope.listingId, scope.ownerParticipantId]));
}

export async function homesListingMissingFields(db: AppDatabase, scope: HomesListingScope): Promise<string[]> {
  const listing = await getHomesListingOwned(db, scope);
  const media = await listHomesListingMedia(db, scope);
  const missing: string[] = [];
  const captured = await db.queryOne("SELECT id FROM homes_listing_events WHERE tenant_id=$1 AND listing_id=$2 AND event_type='listing_description_captured' LIMIT 1", [scope.tenantId, scope.listingId]);
  if (captured && !await homesListingRelationshipConfirmed(db, scope)) missing.push("listing relationship");
  if (listing.latitude === undefined || listing.longitude === undefined) missing.push("canonical location");
  if (!listing.apartmentType) missing.push("apartment type");
  if (!listing.rentMinorUnits || !listing.rentPeriod) missing.push("rent and period");
  if (listing.rentPeriodsDueUpfront === undefined) missing.push("rent periods due upfront");
  if (!listing.feesConfirmed) missing.push("associated fees");
  if (!listing.rentalCosts || listing.rentalCosts.rentMinorUnits !== listing.rentMinorUnits || listing.rentalCosts.rentPeriod !== listing.rentPeriod || listing.rentalCosts.rentPeriods !== listing.rentPeriodsDueUpfront || listing.rentalCosts.errors.length) missing.push("cost breakdown review");
  if (!listing.availabilityDate) missing.push("availability date");
  if (!listing.areaLabel) missing.push("safe area label");
  if (!media.some((item) => item.status === "private_draft" && (item.classification === "interior" || item.classification === "walkthrough"))) {
    missing.push("interior photo or walkthrough");
  }
  if (!media.some((item) => item.status === "private_draft" && (item.classification === "exterior" || item.classification === "surroundings"))) {
    missing.push("exterior or surroundings media");
  }
  return missing;
}

export async function stageHomesListingPublication(
  db: AppDatabase,
  input: HomesListingScope & { expectedVersion: number; sourceEventId: string; traceId: string; expiresAt: string; now?: string },
): Promise<{ listing: HomesListing; summary: string; token: string }> {
  validTimestamp(input.expiresAt, "Homes publication confirmation expiry");
  const now = input.now ?? new Date().toISOString();
  const existing = await findOpenDomainConfirmation(db, HOMES_LISTING_CONFIRMATIONS, {
    tenantId: input.tenantId, actorId: input.actorId, subjectId: input.listingId,
    sessionId: input.conversationIdentity, actionType: "publish_listing",
  });
  if (existing && existing.confirmation.expiresAt > now) {
    const listing = await getHomesListingOwned(db, input);
    if (existing.confirmation.payload.listingVersion === listing.version && existing.confirmation.payload.reviewDigest === listing.reviewDigest) {
      return { listing, summary: existing.confirmation.displayedSummary, token: existing.token };
    }
  }
  const missing = await homesListingMissingFields(db, input);
  if (missing.length > 0) throw new Error(`Homes listing is incomplete: ${missing.map(field => field === "rent periods due upfront" ? "rent periods included in Total package" : field).join(", ")}.`);
  return await db.transaction(async (transaction) => {
    const current = await lockOwnedListing(transaction, input);
    assertMutableDraft(current, input.expectedVersion);
    const fees = await listHomesListingFees(transaction, input);
    const media = await listHomesListingMedia(transaction, input);
    const nextVersion = current.version + 1;
    const reviewDigest = listingReviewDigest({ ...current, status: "review", version: nextVersion }, fees, media);
    await transaction.execute(
      "UPDATE homes_listings SET status = 'review', version = $1, review_digest = $2, updated_at = $3 WHERE id = $4",
      [nextVersion, reviewDigest, now, current.id],
    );
    const reviewed = await getHomesListingOwned(transaction, input);
    const summary = homesListingReviewSummary(reviewed, fees, media);
    const confirmation = await createDomainConfirmation(transaction, HOMES_LISTING_CONFIRMATIONS, {
      tenantId: input.tenantId,
      actionType: "publish_listing",
      actorId: input.actorId,
      subjectType: "homes_listing",
      subjectId: current.id,
      sessionId: input.conversationIdentity,
      payload: { listingId: current.id, ownerParticipantId: input.ownerParticipantId, listingVersion: nextVersion, reviewDigest },
      displayedSummary: summary,
      expiresAt: input.expiresAt,
      idempotencyKey: `homes-listing-publish:${current.id}:v${nextVersion}:${reviewDigest}`,
      now,
    });
    await recordListingEvent(transaction, {
      tenantId: input.tenantId, listingId: current.id, ownerParticipantId: input.ownerParticipantId, actorId: input.actorId,
      eventType: "publication_review_staged", fromStatus: current.status, toStatus: "review", listingVersion: nextVersion,
      sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: { reviewReady: true, mediaCount: media.length }, now,
    });
    return { listing: reviewed, summary, token: confirmation.token };
  });
}

export async function publishHomesListing(
  db: AppDatabase,
  input: HomesListingScope & { token: string; confirmationEventId: string; traceId: string; now?: string },
): Promise<HomesListing> {
  return await db.transaction(async (transaction) => {
    const now = input.now ?? new Date().toISOString();
    const current = await lockOwnedListing(transaction, input);
    const confirmation = await claimDomainConfirmation(transaction, HOMES_LISTING_CONFIRMATIONS, {
      tenantId: input.tenantId, token: input.token, actorId: input.actorId, subjectId: input.listingId,
      sessionId: input.conversationIdentity, confirmationEventId: input.confirmationEventId, now,
    });
    if (current.status !== "review" || current.version !== confirmation.payload.listingVersion
      || current.reviewDigest !== confirmation.payload.reviewDigest || current.ownerParticipantId !== confirmation.payload.ownerParticipantId) {
      throw new Error("Homes listing changed after review. Nothing was published.");
    }
    const missing = await homesListingMissingFields(transaction, input);
    if (missing.length > 0) throw new Error("Homes listing is no longer complete. Nothing was published.");
    const publishedExpiry = current.expiresAt ?? new Date(Date.parse(now) + 30 * 24 * 60 * 60_000).toISOString();
    const changed = await transaction.execute(
      `UPDATE homes_listings SET status = 'published', published_at = $1, expires_at = $2, updated_at = $3
       WHERE id = $4 AND status = 'review' AND version = $5 AND review_digest = $6`,
      [now, publishedExpiry, now, current.id, current.version, current.reviewDigest],
    );
    if (Number(changed.changes) !== 1) throw new Error("Homes listing publication lost its current review boundary.");
    await transaction.execute(
      "UPDATE homes_listing_media SET status = 'approved', approved_at = $1 WHERE listing_id = $2 AND tenant_id = $3 AND status = 'private_draft'",
      [now, current.id, input.tenantId],
    );
    await recordListingEvent(transaction, {
      tenantId: input.tenantId, listingId: current.id, ownerParticipantId: input.ownerParticipantId, actorId: input.actorId,
      eventType: "listing_published", fromStatus: "review", toStatus: "published", listingVersion: current.version,
      sourceEventId: input.confirmationEventId, traceId: input.traceId, metadata: { publicationConfirmed: true }, now,
    });
    await completeDomainConfirmation(transaction, HOMES_LISTING_CONFIRMATIONS, {
      tenantId: input.tenantId, id: confirmation.id, result: { listingId: current.id, status: "published", version: current.version }, now,
    });
    return await getHomesListingOwned(transaction, input);
  });
}

export async function cancelHomesListingPublication(
  db: AppDatabase,
  input: HomesListingScope & { token: string; sourceEventId: string; traceId: string; now?: string },
): Promise<HomesListing> {
  return await db.transaction(async (transaction) => {
    const now = input.now ?? new Date().toISOString();
    const current = await lockOwnedListing(transaction, input);
    await cancelDomainConfirmation(transaction, HOMES_LISTING_CONFIRMATIONS, {
      tenantId: input.tenantId, token: input.token, actorId: input.actorId, subjectId: input.listingId,
      sessionId: input.conversationIdentity, now,
    });
    await transaction.execute(
      "UPDATE homes_listings SET status = 'draft', review_digest = NULL, version = version + 1, updated_at = $1 WHERE id = $2 AND status = 'review'",
      [now, current.id],
    );
    const listing = await getHomesListingOwned(transaction, input);
    await recordListingEvent(transaction, {
      tenantId: input.tenantId, listingId: current.id, ownerParticipantId: input.ownerParticipantId, actorId: input.actorId,
      eventType: "publication_review_cancelled", fromStatus: current.status, toStatus: "draft", listingVersion: listing.version,
      sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: { publicationConfirmed: false }, now,
    });
    return listing;
  });
}

export async function withdrawHomesListing(
  db: AppDatabase,
  input: HomesListingScope & { sourceEventId: string; traceId: string; now?: string },
): Promise<HomesListing> {
  return await terminalListingTransition(db, input, "withdrawn", "listing_withdrawn");
}

export async function expireHomesListing(
  db: AppDatabase,
  input: HomesListingScope & { sourceEventId: string; traceId: string; now?: string },
): Promise<HomesListing> {
  return await terminalListingTransition(db, input, "expired", "listing_expired");
}

export async function rejectHomesListing(
  db: AppDatabase,
  input: HomesListingScope & { sourceEventId: string; traceId: string; now?: string },
): Promise<HomesListing> {
  return await terminalListingTransition(db, input, "rejected", "listing_rejected");
}

/**
 * Share-locks a participant row inside the caller's transaction and refuses one that is gone or
 * erased. A write whose session was resolved before an erasure committed waits for it here, then
 * writes nothing for the erased participant. Take it before any other row lock.
 */
export async function requireLiveHomesParticipant(transaction: AppDatabase, tenantId: string, participantId: string): Promise<void> {
  const participant = await transaction.queryOne<{ erased_at: string | null }>(
    "SELECT erased_at FROM homes_participants WHERE tenant_id = $1 AND id = $2 FOR SHARE", [tenantId, participantId]);
  if (!participant || participant.erased_at) throw new Error("Sign in with your WhatsApp number to continue.");
}

export async function reportHomesListing(
  db: AppDatabase,
  input: { tenantId: string; listingId: string; reporterParticipantId: string; reason: string; details?: string; sourceEventId: string; now?: string },
): Promise<{ id: string; status: "open" }> {
  const reason = boundedText(input.reason, "Homes report reason", 120);
  const details = input.details ? boundedText(input.details, "Homes report details", 1_000) : undefined;
  const now = input.now ?? new Date().toISOString();
  return await db.transaction(async (db) => {
  await requireLiveHomesParticipant(db, input.tenantId, input.reporterParticipantId);
  const existing = await db.queryOne<{ id: string; status: "open" }>(
    `SELECT id, status FROM homes_listing_reports
     WHERE tenant_id = $1 AND listing_id = $2 AND reporter_participant_id = $3 AND source_event_id = $4`,
    [input.tenantId, input.listingId, input.reporterParticipantId, input.sourceEventId],
  );
  if (existing) return existing;
  const id = randomUUID();
  await db.execute(
    `INSERT INTO homes_listing_reports (
      id, tenant_id, listing_id, reporter_participant_id, reason, details, status, source_event_id, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $9)`,
    [id, input.tenantId, input.listingId, input.reporterParticipantId, reason, details ?? null, input.sourceEventId, now, now],
  );
  return { id, status: "open" as const };
  });
}

export function homesListingReviewSummary(listing: HomesListing, fees: HomesListingFee[], media: HomesListingMedia[]): string {
  const costs = homesCostBreakdown(listing, fees);
  const interiorCount = media.filter((item) => item.classification === "interior" || item.classification === "walkthrough").length;
  const exteriorCount = media.filter((item) => item.classification === "exterior" || item.classification === "surroundings").length;
  const summary = [
    `Review listing v${listing.version}`,
    `Type: ${required(listing.apartmentType, "Apartment type")}`,
    `Rent: ${formatNaira(requiredNumber(listing.rentMinorUnits, "Rent"))} ${listing.rentPeriod}`,
    ...costs.lines,
    ...(listing.rentalCosts ? [] : [`Total package${costs.complete ? "" : " not confirmed, known charges"}: ${formatNaira(costs.knownUpfrontMinorUnits)}`]),
    `Available: ${required(listing.availabilityDate, "Availability")}`,
    `Area: ${required(listing.areaLabel, "Area label")}`,
    "Canonical location: privately captured",
    `Private media ready: ${interiorCount} interior/walkthrough, ${exteriorCount} exterior/surroundings`,
    "By publishing, you confirm you have permission to publish these details and media. Forwarding alone proves neither ownership nor authority to collect fees.",
  ].join("\n");
  if (summary.length > 30000) throw new Error("Homes listing review exceeds the supported itemised review size.");
  return summary;
}

async function mutateDraft(
  db: AppDatabase,
  input: HomesListingScope & { expectedVersion: number; sourceEventId: string; traceId: string; now?: string },
  eventType: string,
  mutate: (transaction: AppDatabase, listing: HomesListing, now: string) => Promise<Record<string, unknown>>,
): Promise<HomesListing> {
  return await db.transaction(async (transaction) => {
    const duplicate = await transaction.queryOne<{ id: string }>(
      "SELECT id FROM homes_listing_events WHERE tenant_id = $1 AND listing_id = $2 AND source_event_id = $3 AND event_type = $4",
      [input.tenantId, input.listingId, input.sourceEventId, eventType],
    );
    if (duplicate) return await getHomesListingOwned(transaction, input);
    const current = await lockOwnedListing(transaction, input);
    assertMutableDraft(current, input.expectedVersion);
    if (current.rentalCosts && ["listing_fee_replaced", "listing_details_updated"].includes(eventType) && (eventType === "listing_fee_replaced" || (input as {rentMinorUnits?: number}).rentMinorUnits !== undefined || (input as {feesConfirmed?: boolean}).feesConfirmed !== undefined || (input as {rentPeriodsDueUpfront?: number}).rentPeriodsDueUpfront !== undefined || (input as {rentPeriod?: string}).rentPeriod !== undefined)) throw new Error("Review the complete rental costs to change rent or fees.");
    const now = input.now ?? new Date().toISOString();
    const metadata = await mutate(transaction, current, now);
    const updated = await getHomesListingOwned(transaction, input);
    await transaction.execute(
      `UPDATE platform_pending_confirmations SET status = 'invalidated', updated_at = $1
       WHERE tenant_id = $2 AND domain = 'homes' AND subject_id = $3 AND status = 'awaiting_confirmation'`,
      [now, input.tenantId, input.listingId],
    );
    await recordListingEvent(transaction, {
      tenantId: input.tenantId, listingId: current.id, ownerParticipantId: input.ownerParticipantId, actorId: input.actorId,
      eventType, fromStatus: current.status, toStatus: updated.status, listingVersion: updated.version,
      sourceEventId: input.sourceEventId, traceId: input.traceId, metadata, now,
    });
    return updated;
  });
}

async function terminalListingTransition(
  db: AppDatabase,
  input: HomesListingScope & { sourceEventId: string; traceId: string; now?: string },
  status: Extract<HomesListingStatus, "withdrawn" | "expired" | "rejected">,
  eventType: string,
): Promise<HomesListing> {
  return await db.transaction(async (transaction) => {
    const current = await lockOwnedListing(transaction, input);
    if (["withdrawn", "expired", "rejected"].includes(current.status)) return current;
    const now = input.now ?? new Date().toISOString();
    const terminalColumn = status === "withdrawn" ? "withdrawn_at" : status === "expired" ? "expires_at" : "rejected_at";
    await transaction.execute(
      `UPDATE homes_listings SET status = $1, ${terminalColumn} = $2, review_digest = NULL, version = version + 1, updated_at = $3 WHERE id = $4`,
      [status, now, now, current.id],
    );
    await transaction.execute(
      `UPDATE platform_pending_confirmations SET status = 'invalidated', updated_at = $1
       WHERE tenant_id = $2 AND domain = 'homes' AND subject_id = $3 AND status = 'awaiting_confirmation'`,
      [now, input.tenantId, input.listingId],
    );
    const updated = await getHomesListingOwned(transaction, input);
    await recordListingEvent(transaction, {
      tenantId: input.tenantId, listingId: current.id, ownerParticipantId: input.ownerParticipantId, actorId: input.actorId,
      eventType, fromStatus: current.status, toStatus: status, listingVersion: updated.version,
      sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: { terminal: true }, now,
    });
    return updated;
  });
}

async function lockOwnedListing(db: AppDatabase, scope: HomesListingScope): Promise<HomesListing> {
  const row = await db.queryOne<ListingRow>(
    `SELECT * FROM homes_listings WHERE id = $1 AND tenant_id = $2 AND owner_participant_id = $3 AND conversation_identity = $4 FOR UPDATE`,
    [scope.listingId, scope.tenantId, scope.ownerParticipantId, scope.conversationIdentity],
  );
  if (!row) throw new Error("Homes listing mutation is outside the exact owner, tenant, or conversation scope.");
  return mapListing(row);
}

function assertMutableDraft(listing: HomesListing, expectedVersion: number): void {
  if (listing.status !== "draft" && listing.status !== "review") throw new Error(`Homes listing in ${listing.status} state cannot be edited.`);
  if (listing.version !== expectedVersion) throw new Error("Homes listing changed. Review the current version before continuing.");
}

/** A deposit keeps its own identity unless the fee catalogue lists it as an alias. */
export function homesFeeKey(label: string, feeTypes: readonly RentalFeeType[] = []): string {
  const normalize = (value: string) => value.toLowerCase().trim().replace(/\s+(?:fees?|charges?|price)$/, "");
  const normalized = normalize(label);
  const type = feeTypes.find(({ customNameRequired, displayName, shortName, aliases }) =>
    !customNameRequired && [displayName, shortName ?? displayName, ...aliases].some(name => normalize(name) === normalized));
  return type ? `type:${type.id}` : `label:${normalized}`;
}

export async function recordHomesUnclearListingFee(
  db: AppDatabase,
  scope: HomesListingScope & { expectedVersion: number; sourceEventId: string; traceId: string; now: string },
  detail: { labels?: string[]; finishRequested?: string[] },
): Promise<void> {
  await mutateDraft(db, scope, detail.finishRequested ? "listing_fee_finish_requested" : "listing_fee_unclear", async (tx, listing, now) => {
    if (listing.rentalCosts) throw new Error("Review the complete rental costs to change rent or fees.");
    await tx.execute("UPDATE homes_listings SET fees_confirmed = FALSE, status = 'draft', version = version + 1, review_digest = NULL, updated_at = $1 WHERE id = $2", [now, listing.id]);
    return { unreadLabels: detail.labels ?? detail.finishRequested };
  });
}

/**
 * Fees the lister named without a readable amount, before or after this message. At the finish step, one warning lets
 * them finish without those fees, until another unread fee arrives.
 */
export async function listHomesUnclearListingFees(db: AppDatabase, scope: HomesListingScope & { sourceEventId: string }, feeTypes: readonly RentalFeeType[], view: "before" | "after" | "finish" = "finish"): Promise<string[]> {
  const events = await db.query<{ event_type: string; fee_label: string | null; answers: string | null; source_event_id: string; unread_labels: string[] | null }>(
    `SELECT event_type, source_event_id, metadata_json::jsonb->>'feeLabel' AS fee_label, metadata_json::jsonb->>'answers' AS answers, metadata_json::jsonb->'unreadLabels' AS unread_labels
     FROM homes_listing_events
     WHERE tenant_id = $1 AND listing_id = $2 AND owner_participant_id = $3
       AND (event_type IN ('listing_fee_unclear', 'listing_fee_replaced', 'listing_fee_finish_requested')
         OR (event_type = 'listing_details_updated' AND metadata_json::jsonb->>'feesConfirmed' = 'true'))
     ORDER BY listing_version, created_at`,
    [scope.tenantId, scope.listingId, scope.ownerParticipantId],
  );
  const pending = new Map<string, string>();
  let warned = false;
  for (const event of events) {
    if (view === "before" && event.source_event_id === scope.sourceEventId) break;
    if (event.event_type === "listing_fee_finish_requested") {
      if (view === "finish" && event.source_event_id === scope.sourceEventId) return event.unread_labels ?? [];
      warned = true;
    } else if (event.event_type === "listing_fee_unclear") {
      for (const label of event.unread_labels ?? [event.fee_label || "the unnamed fee"]) pending.set(homesFeeKey(label, feeTypes), label);
      warned = false;
    } else if (event.event_type === "listing_fee_replaced") {
      pending.delete(homesFeeKey(event.fee_label ?? "", feeTypes));
      pending.delete(homesFeeKey(event.answers ?? "", feeTypes));
    } else {
      pending.clear();
      warned = false;
    }
  }
  return warned && view === "finish" ? [] : [...pending.values()];
}

async function recordListingEvent(
  db: AppDatabase,
  input: {
    tenantId: string; listingId: string; ownerParticipantId: string; actorId: string; eventType: string;
    fromStatus?: HomesListingStatus; toStatus?: HomesListingStatus; listingVersion: number; sourceEventId: string;
    traceId: string; metadata: Record<string, unknown>; now: string;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO homes_listing_events (
      id, tenant_id, listing_id, owner_participant_id, actor_id, event_type, from_status, to_status,
      listing_version, source_event_id, trace_id, metadata_json, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
    ON CONFLICT (tenant_id, listing_id, source_event_id, event_type) DO NOTHING`,
    [randomUUID(), input.tenantId, input.listingId, input.ownerParticipantId, input.actorId, input.eventType,
      input.fromStatus ?? null, input.toStatus ?? null, input.listingVersion, input.sourceEventId, input.traceId,
      JSON.stringify(canonicalValue(input.metadata)), input.now],
  );
}

function listingReviewDigest(listing: HomesListing, fees: HomesListingFee[], media: HomesListingMedia[]): string {
  return createHash("sha256").update(JSON.stringify(canonicalValue({
    id: listing.id,
    ownerParticipantId: listing.ownerParticipantId,
    version: listing.version,
    apartmentType: listing.apartmentType,
    rentMinorUnits: listing.rentMinorUnits,
    currency: listing.currency,
    rentPeriod: listing.rentPeriod,
    rentPeriodsDueUpfront: listing.rentPeriodsDueUpfront,
    feesConfirmed: listing.feesConfirmed,
    rentalCosts: listing.rentalCosts,
    availabilityDate: listing.availabilityDate,
    latitude: listing.latitude,
    longitude: listing.longitude,
    locationSource: listing.locationSource,
    areaLabel: listing.areaLabel,
    fees: fees.map((fee) => ({ label: fee.label, amountMinorUnits: fee.amountMinorUnits, cadence: fee.cadence, dueTiming: fee.dueTiming, refundable: fee.refundable, periodsDueUpfront: fee.periodsDueUpfront, sourceEventId: fee.sourceEventId })),
    media: media.map((item) => ({ id: item.id, classification: item.classification, contentSha256: item.contentSha256 })),
  }))).digest("hex");
}

function validateHomesMedia(file: IncomingUploadFile): {
  contentType: string; originalName: string; extension: string; mediaType: "photo" | "video"; sha256: string;
} {
  const contentType = required(file.contentType.split(";")[0]?.toLowerCase(), "Homes media content type");
  const allowed: Record<string, { extensions: string[]; mediaType: "photo" | "video" }> = {
    "image/jpeg": { extensions: [".jpg", ".jpeg"], mediaType: "photo" },
    "image/png": { extensions: [".png"], mediaType: "photo" },
    "image/webp": { extensions: [".webp"], mediaType: "photo" },
    "video/mp4": { extensions: [".mp4"], mediaType: "video" },
    "video/quicktime": { extensions: [".mov"], mediaType: "video" },
    "video/webm": { extensions: [".webm"], mediaType: "video" },
  };
  const policy = allowed[contentType];
  if (!policy) throw new Error("Homes media must be a supported private photo or walkthrough video.");
  const maximumBytes = policy.mediaType === "video" ? HOMES_MAX_VIDEO_BYTES : HOMES_MAX_PHOTO_BYTES;
  if (file.data.byteLength <= 0 || file.data.byteLength > maximumBytes) {
    throw new Error(`Homes ${policy.mediaType} must be between 1 byte and ${maximumBytes / 1_000_000} MB.`);
  }
  if (!looksLikeContentType(file.data, contentType)) throw new Error("Homes media content does not match its declared type.");
  const originalName = (basename(file.fileName).replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 120) || "homes-media").trim();
  const suppliedExtension = extname(originalName).toLowerCase();
  if (suppliedExtension && !policy.extensions.includes(suppliedExtension)) throw new Error("Homes media extension does not match its declared type.");
  return {
    contentType,
    originalName,
    extension: suppliedExtension || policy.extensions[0]!,
    mediaType: policy.mediaType,
    sha256: createHash("sha256").update(file.data).digest("hex"),
  };
}

function looksLikeContentType(data: Buffer, contentType: string): boolean {
  if (contentType === "image/jpeg") return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (contentType === "image/png") return data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (contentType === "image/webp") return data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP";
  if (contentType === "video/mp4" || contentType === "video/quicktime") return data.length > 12 && data.subarray(4, 8).toString("ascii") === "ftyp";
  if (contentType === "video/webm") return data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  return false;
}

function mapParticipant(row: ParticipantRow): HomesParticipant {
  return { id: row.id, tenantId: row.tenant_id, canonicalPhone: row.canonical_phone, createdAt: row.created_at, updatedAt: row.updated_at };
}

function mapListing(row: ListingRow): HomesListing {
  return {
    id: row.id, tenantId: row.tenant_id, ownerParticipantId: row.owner_participant_id,
    conversationIdentity: row.conversation_identity, sourceRouteId: row.source_route_id, sourceEventId: row.source_event_id,
    status: row.status, ...(row.apartment_type ? { apartmentType: row.apartment_type } : {}),
    ...(row.rent_minor_units !== null ? { rentMinorUnits: Number(row.rent_minor_units) } : {}),
    ...(row.currency ? { currency: row.currency } : {}), ...(row.rent_period ? { rentPeriod: row.rent_period } : {}),
    ...(row.rental_costs_json ? { rentalCosts: JSON.parse(row.rental_costs_json) as RentalCostBreakdown } : {}),
    feesConfirmed: Boolean(row.fees_confirmed), ...(row.rent_periods_due_upfront !== null ? { rentPeriodsDueUpfront: Number(row.rent_periods_due_upfront) } : {}), ...(row.availability_date ? { availabilityDate: row.availability_date } : {}),
    ...(row.latitude !== null ? { latitude: Number(row.latitude) } : {}), ...(row.longitude !== null ? { longitude: Number(row.longitude) } : {}),
    ...(row.location_source ? { locationSource: row.location_source } : {}),
    ...(row.location_provenance_event_id ? { locationProvenanceEventId: row.location_provenance_event_id } : {}),
    ...(row.area_label ? { areaLabel: row.area_label } : {}), version: Number(row.version),
    ...(row.review_digest ? { reviewDigest: row.review_digest } : {}), ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    ...(row.published_at ? { publishedAt: row.published_at } : {}), ...(row.withdrawn_at ? { withdrawnAt: row.withdrawn_at } : {}),
    ...(row.rejected_at ? { rejectedAt: row.rejected_at } : {}), createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function mapFee(row: FeeRow): HomesListingFee {
  return { id: row.id, listingId: row.listing_id, label: row.label, amountMinorUnits: Number(row.amount_minor_units), currency: row.currency, cadence: row.cadence, dueTiming: row.due_timing, ...(row.refundable !== null ? { refundable: row.refundable } : {}), ...(row.upfront_periods !== null ? { periodsDueUpfront: row.upfront_periods } : {}), sourceEventId: row.source_event_id };
}

function mapMedia(row: MediaRow): HomesListingMedia {
  return {
    id: row.id, listingId: row.listing_id, ownerParticipantId: row.owner_participant_id, classification: row.classification,
    mediaType: row.media_type, status: row.status, provider: row.provider, providerMediaId: row.provider_media_id,
    providerMessageId: row.provider_message_id, originalName: row.original_name, contentType: row.content_type,
    byteSize: Number(row.byte_size), contentSha256: row.content_sha256, storageKey: row.storage_key, createdAt: row.created_at,
    ...(row.approved_at ? { approvedAt: row.approved_at } : {}),
  };
}

function boundedText(value: string, label: string, max: number): string {
  const text = required(value, label).replace(/\s+/g, " ");
  if (text.length > max) throw new Error(`${label} must be ${max} characters or fewer.`);
  return text;
}

function validDate(value: string, label: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || (!Number.isFinite(Date.parse(`${value}T00:00:00.000Z`)) || new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) !== value)) throw new Error(`${label} must use YYYY-MM-DD.`);
  return value;
}

function validTimestamp(value: string, label: string): string {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} must be an ISO timestamp.`);
  return value;
}

function required(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required.`);
  return result;
}

function requiredNumber(value: number | undefined, label: string): number {
  if (value === undefined) throw new Error(`${label} is required.`);
  return value;
}

function looksLikeExactStreetAddress(value: string): boolean {
  const normalized = value.normalize("NFKC").replace(/[^\p{L}\p{N}\s]/gu, " ");
  // District suffix numbers are public; a leading house number never is.
  return /^\s*\p{N}/u.test(normalized)
    || /\p{N}/u.test(normalized) && /(?:^|[^\p{L}])(?:street|str|st|road|rd|avenue|ave|close|crescent|cres|lane|ln|drive|dr|way|boulevard|blvd|court|ct|terrace|ter|highway|hwy|house|flat|plot|block|unit)(?=$|[^\p{L}])/iu.test(normalized);
}

export function publicHomesAreaLabel(value: string | null | undefined): string | undefined {
  return value && !looksLikeExactStreetAddress(value) ? value : undefined;
}

export function publicHomesApartmentReference(listingId: string): string {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(listingId)
    ? `Apartment ${listingId.slice(0, 8).toUpperCase()}` : "Apartment";
}

function safePathPart(value: string): string {
  const part = value.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80);
  if (!part) throw new Error("Homes storage scope is invalid.");
  return part;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalValue(item)]));
}

function isUniqueViolation(error: unknown): boolean {
  return /unique|duplicate|23505/i.test(error instanceof Error ? error.message : String(error));
}
