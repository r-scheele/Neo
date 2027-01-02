import { publicRentalCostBreakdown } from "../homes-costs";
import type { RentalCostBreakdown } from "../homes-rental-costs";
import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { UploadStorageTimeoutError, type IncomingUploadFile, type UploadStorage } from "../../shared/uploads";
import {
  addHomesListingMedia,
  HOMES_MAX_PHOTO_BYTES,
  HOMES_MAX_VIDEO_BYTES,
  cancelHomesListingPublication,
  homesListingRelationshipConfirmed,
  createOrResumeHomesListingDraft,
  findOpenHomesListing,
  getHomesListingOwned,
  getOrCreateHomesParticipant,
  homesListingMissingFields,
  homesListingReviewSummary,
  listHomesFeesByListing,
  listHomesListingFees,
  listHomesListingMedia,
  publishHomesListing,
  publicHomesAreaLabel,
  replaceHomesListingFee,
  setHomesListingLocation,
  stageHomesListingPublication,
  updateHomesListingDetails,
  withdrawHomesListing,
  type HomesListing,
  type HomesListingFee,
  type HomesListingMedia,
  type HomesListingScope,
} from "../homes-listings";
import { withHomesListingsErrors } from "./errors";
import {
  HomesListingsError,
  type HomesListerRole,
  type HomesListingDraftStep,
  type HomesListingDraftStepId,
  type HomesMobileListingFeeView,
  type HomesMobileListingMediaView,
  type HomesMobileListingOwnerView,
  type HomesMobileListingPublicView,
  type HomesMobileListingSummary,
  type HomesMobileListingsSession,
} from "./types";

export const HOMES_MOBILE_LISTING_PROVIDER = "mobile";
export const HOMES_MOBILE_MAX_UPLOAD_BYTES = HOMES_MAX_VIDEO_BYTES;
export const HOMES_MOBILE_DEFAULT_CONFIRMATION_MINUTES = 30;

const DEFAULT_ROUTE_ID = "homes-primary";

type ListingRow = {
  id: string;
  tenant_id: string;
  owner_participant_id: string;
  conversation_identity: string;
  source_route_id: string;
  source_event_id: string;
  status: HomesListing["status"];
  apartment_type: string | null;
  rent_minor_units: string | number | null;
  currency: "NGN" | null;
  rent_period: "monthly" | "annual" | null;
  rent_periods_due_upfront: number | null;
  fees_confirmed: boolean;
  rental_costs_json: string | null;
  availability_date: string | null;
  latitude: string | number | null;
  longitude: string | number | null;
  location_source: HomesListing["locationSource"] | null;
  area_label: string | null;
  version: number;
  review_digest: string | null;
  expires_at: string | null;
  published_at: string | null;
  withdrawn_at: string | null;
  rejected_at: string | null;
  created_at: string;
  updated_at: string;
};

const LISTING_COLUMNS = `id, tenant_id, owner_participant_id, conversation_identity, source_route_id, source_event_id,
  status, apartment_type, rent_minor_units, currency, rent_period, rent_periods_due_upfront, fees_confirmed, rental_costs_json,
  availability_date, latitude, longitude, location_source, area_label, version, review_digest, expires_at,
  published_at, withdrawn_at, rejected_at, created_at, updated_at`;

type ProfileRow = {
  listing_id: string;
  lister_role: HomesListerRole;
  agency_name: string | null;
};

export type HomesMobileListingScopeInput = {
  tenantId: string;
  actorId: string;
  ownerParticipantId: string;
  listingId: string;
  conversationIdentity: string;
};

/**
 * Resolves the canonical Homes participant for the session. The participant row
 * is the same row WhatsApp uses for this phone number, so a mobile lister and
 * a WhatsApp lister are the same person with the same listings.
 */
export async function resolveHomesMobileListingOwner(
  db: AppDatabase,
  session: HomesMobileListingsSession,
): Promise<{ participantId: string; canonicalPhone: string; tenantId: string }> {
  const tenantId = session.tenantId?.trim();
  if (!tenantId) throw new HomesListingsError("not_authenticated", "A signed-in Homes session is required.", 401);
  const phone = session.canonicalPhone?.trim();
  if (!phone) throw new HomesListingsError("not_authenticated", "A signed-in Homes session is required.", 401);
  const participant = await withHomesListingsErrors(() => getOrCreateHomesParticipant(db, { tenantId, phoneNumber: phone }));
  if (session.participantId && session.participantId !== participant.id) {
    throw new HomesListingsError(
      "forbidden",
      "This session is not linked to the canonical Homes participant for this number.",
      403,
    );
  }
  return { participantId: participant.id, canonicalPhone: participant.canonicalPhone, tenantId };
}

/**
 * The WhatsApp conversation identity for a participant. WhatsApp stores
 * listings under `<routeId>:<canonicalPhone>`, so the mobile lane reuses the
 * same identity and reaches the same canonical listing rows.
 */
export function homesMobileConversationIdentity(session: HomesMobileListingsSession, canonicalPhone: string): string {
  const routeId = session.routeId?.trim() || process.env.HOMES_ROUTE_ID?.trim() || DEFAULT_ROUTE_ID;
  return `${routeId}:${canonicalPhone}`;
}

async function findOpenListingForOwner(
  db: AppDatabase,
  input: { tenantId: string; ownerParticipantId: string; conversationIdentity: string },
): Promise<HomesListing | undefined> {
  const exact = await findOpenHomesListing(db, input);
  if (exact) return exact;
  // A WhatsApp lister may sit under a differently named route identity, so the
  // second lookup drops the conversation identity. This is the only place in
  // the lane where it is dropped, and it never crosses an owner: the tenant
  // and the owner participant are still required, so no lister can reach
  // another lister's draft. The lane resumes that draft instead of creating
  // a second listing for the same person.
  const row = await db.queryOne<ListingRow>(
    `SELECT ${LISTING_COLUMNS} FROM homes_listings
     WHERE tenant_id = $1 AND owner_participant_id = $2 AND status IN ('draft', 'review')
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [input.tenantId, input.ownerParticipantId],
  );
  return row ? mapListingRow(row) : undefined;
}

async function findOwnedListing(
  db: AppDatabase,
  input: { tenantId: string; ownerParticipantId: string; listingId: string },
  lock = false,
): Promise<HomesListing> {
  const row = await db.queryOne<ListingRow>(
    `SELECT ${LISTING_COLUMNS} FROM homes_listings WHERE id = $1 AND tenant_id = $2 AND owner_participant_id = $3${lock ? " FOR UPDATE" : ""}`,
    [input.listingId, input.tenantId, input.ownerParticipantId],
  );
  if (!row) throw new HomesListingsError("not_found", "That listing is not available in your account.", 404);
  return mapListingRow(row);
}

/**
 * Builds the domain scope for a listing the session owns. The scope keeps the
 * listing's own conversation identity so a WhatsApp-created listing stays
 * manageable from the app, while the owner check still comes from the session.
 */
export function homesMobileListingScope(
  session: HomesMobileListingsSession,
  listing: HomesListing,
  participantId: string,
): HomesMobileListingScopeInput {
  return {
    tenantId: session.tenantId,
    actorId: session.canonicalPhone,
    ownerParticipantId: participantId,
    listingId: listing.id,
    conversationIdentity: listing.conversationIdentity,
  };
}

export async function startHomesMobileListingDraft(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { sourceEventId?: string; now?: string } = {},
): Promise<{ listing: HomesListing; created: boolean }> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const conversationIdentity = homesMobileConversationIdentity(session, owner.canonicalPhone);
  const existing = await findOpenListingForOwner(db, {
    tenantId: owner.tenantId,
    ownerParticipantId: owner.participantId,
    conversationIdentity,
  });
  if (existing) return { listing: existing, created: false };
  const created = await withHomesListingsErrors(() => createOrResumeHomesListingDraft(db, {
    tenantId: owner.tenantId,
    actorId: owner.canonicalPhone,
    phoneNumber: owner.canonicalPhone,
    conversationIdentity,
    sourceRouteId: session.routeId?.trim() || process.env.HOMES_ROUTE_ID?.trim() || DEFAULT_ROUTE_ID,
    sourceEventId: input.sourceEventId?.trim() || `mobile-listing-draft:${owner.participantId}:${randomUUID()}`,
    traceId: `mobile:${session.sessionId}`,
    now: input.now,
  }));
  return { listing: created.listing, created: created.created };
}

export async function getHomesMobileListingDraft(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { listingId?: string } = {},
): Promise<HomesMobileListingOwnerView | undefined> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = input.listingId
    ? await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId })
    : await findOpenListingForOwner(db, {
      tenantId: owner.tenantId,
      ownerParticipantId: owner.participantId,
      conversationIdentity: homesMobileConversationIdentity(session, owner.canonicalPhone),
    });
  if (!listing) return undefined;
  return await buildOwnerView(db, session, owner.participantId, listing);
}

export async function setHomesMobileListingRole(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { listingId: string; listerRole: HomesListerRole; agencyName?: string; sourceEventId?: string; now?: string },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  if (!["moving_out", "landlord", "agent"].includes(input.listerRole)) {
    throw new HomesListingsError("invalid_request", "Choose whether you are moving out, a landlord or an agent.", 400);
  }
  const agencyName = input.agencyName?.trim();
  if (input.listerRole === "agent" && !agencyName) {
    throw new HomesListingsError("invalid_request", "An agency name is required when listing as an agent.", 400);
  }
  if (agencyName && agencyName.length > 160) {
    throw new HomesListingsError("invalid_request", "Use an agency name of at most 160 characters.", 400);
  }
  const now = input.now ?? new Date().toISOString();
  await db.transaction(async (transaction) => {
    const current = await findOwnedListing(transaction, {
      tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id,
    }, true);
    assertEditableDraft(current);
    const previous = await readListerProfile(transaction, owner.tenantId, listing.id);
    const nextAgency = input.listerRole === "agent" ? agencyName : undefined;
    if (previous?.listerRole === input.listerRole && previous?.agencyName === nextAgency) return;
    await transaction.execute(
      `INSERT INTO homes_mobile_listing_profiles (
         tenant_id, listing_id, owner_participant_id, lister_role, agency_name, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (tenant_id, listing_id) DO UPDATE SET
         lister_role = EXCLUDED.lister_role, agency_name = EXCLUDED.agency_name, updated_at = EXCLUDED.updated_at`,
      [owner.tenantId, listing.id, owner.participantId, input.listerRole, nextAgency ?? null, now],
    );
    await transaction.execute(
      "UPDATE homes_listings SET status = 'draft', review_digest = NULL, version = version + 1, updated_at = $1 WHERE id = $2",
      [now, listing.id],
    );
    await transaction.execute(
      "UPDATE platform_pending_confirmations SET status = 'invalidated', updated_at = $1 WHERE tenant_id = $2 AND domain = 'homes' AND subject_id = $3 AND status = 'awaiting_confirmation'",
      [now, owner.tenantId, listing.id],
    );
    await transaction.execute(
      `INSERT INTO homes_listing_events (
         id, tenant_id, listing_id, owner_participant_id, actor_id, event_type, from_status, to_status,
         listing_version, source_event_id, trace_id, metadata_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'listing_role_updated', $6, 'draft', $7, $8, $9, $10, $11)`,
      [randomUUID(), owner.tenantId, listing.id, owner.participantId, session.canonicalPhone, current.status, current.version + 1,
        input.sourceEventId ?? `mobile-listing-role:${listing.id}:v${current.version}`, `mobile:${session.sessionId}`,
        JSON.stringify({ listerRole: input.listerRole }), now],
    );
  });
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

export async function updateHomesMobileListingDetails(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: {
    listingId: string;
    expectedVersion: number;
    apartmentType?: string;
    rentMinorUnits?: number;
    rentPeriod?: "monthly" | "annual";
    rentPeriodsDueUpfront?: number;
    availabilityDate?: string;
    areaLabel?: string;
    feesConfirmed?: boolean;
    sourceEventId?: string;
    now?: string;
  },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  await withHomesListingsErrors(() => updateHomesListingDetails(db, {
    ...scope,
    expectedVersion: input.expectedVersion,
    apartmentType: input.apartmentType,
    rentMinorUnits: input.rentMinorUnits,
    rentPeriod: input.rentPeriod,
    rentPeriodsDueUpfront: input.rentPeriodsDueUpfront,
    availabilityDate: input.availabilityDate,
    areaLabel: input.areaLabel,
    feesConfirmed: input.feesConfirmed,
    sourceEventId: input.sourceEventId?.trim() || stableEventId("mobile-listing-details", listing.id, {
      expectedVersion: input.expectedVersion,
      apartmentType: input.apartmentType,
      rentMinorUnits: input.rentMinorUnits,
      rentPeriod: input.rentPeriod,
      rentPeriodsDueUpfront: input.rentPeriodsDueUpfront,
      availabilityDate: input.availabilityDate,
      areaLabel: input.areaLabel,
      feesConfirmed: input.feesConfirmed,
    }),
    traceId: `mobile:${session.sessionId}`,
    now: input.now,
  }));
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

export async function replaceHomesMobileListingFee(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: {
    listingId: string;
    expectedVersion: number;
    label: string;
    amountMinorUnits: number;
    cadence: HomesListingFee["cadence"];
    dueTiming?: HomesListingFee["dueTiming"];
    refundable?: boolean;
    periodsDueUpfront?: number;
    sourceEventId?: string;
    now?: string;
  },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  await withHomesListingsErrors(() => replaceHomesListingFee(db, {
    ...scope,
    expectedVersion: input.expectedVersion,
    label: input.label,
    amountMinorUnits: input.amountMinorUnits,
    cadence: input.cadence,
    dueTiming: input.dueTiming,
    refundable: input.refundable,
    periodsDueUpfront: input.periodsDueUpfront,
    sourceEventId: input.sourceEventId?.trim() || stableEventId("mobile-listing-fee", listing.id, {
      expectedVersion: input.expectedVersion,
      label: input.label,
      amountMinorUnits: input.amountMinorUnits,
      cadence: input.cadence,
      dueTiming: input.dueTiming,
      refundable: input.refundable,
      periodsDueUpfront: input.periodsDueUpfront,
    }),
    traceId: `mobile:${session.sessionId}`,
    now: input.now,
  }));
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

/**
 * Removes one fee the lister added by mistake. The Homes domain can replace a
 * fee by label but not delete one, so the lane performs the same audited
 * transition the domain uses for a draft correction.
 */
export async function removeHomesMobileListingFee(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { listingId: string; feeId: string; sourceEventId?: string; now?: string },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const now = input.now ?? new Date().toISOString();
  const sourceEventId = input.sourceEventId?.trim() || `mobile-listing-fee-removed:${listing.id}:${input.feeId}`;
  await db.transaction(async (transaction) => {
    const current = await findOwnedListing(transaction, {
      tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id,
    }, true);
    assertEditableDraft(current);
    if (current.rentalCosts) throw new HomesListingsError("not_editable", "Review the complete rental costs to remove a charge.", 409);
    const fee = await transaction.queryOne<{ id: string }>(
      "SELECT id FROM homes_listing_fees WHERE id = $1 AND tenant_id = $2 AND listing_id = $3 AND owner_participant_id = $4",
      [input.feeId, owner.tenantId, listing.id, owner.participantId],
    );
    if (!fee) throw new HomesListingsError("not_found", "That fee is not available in your listing.", 404);
    await transaction.execute(
      "DELETE FROM homes_listing_fees WHERE id = $1 AND tenant_id = $2 AND listing_id = $3",
      [input.feeId, owner.tenantId, listing.id],
    );
    await transaction.execute(
      "UPDATE homes_listings SET fees_confirmed = false, status = 'draft', review_digest = NULL, version = version + 1, updated_at = $1 WHERE id = $2 AND status IN ('draft', 'review')",
      [now, listing.id],
    );
    await transaction.execute(
      "UPDATE platform_pending_confirmations SET status = 'invalidated', updated_at = $1 WHERE tenant_id = $2 AND domain = 'homes' AND subject_id = $3 AND status = 'awaiting_confirmation'",
      [now, owner.tenantId, listing.id],
    );
    await transaction.execute(
      `INSERT INTO homes_listing_events (
         id, tenant_id, listing_id, owner_participant_id, actor_id, event_type, from_status, to_status,
         listing_version, source_event_id, trace_id, metadata_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'listing_fee_removed', $6, 'draft', $7, $8, $9, $10, $11)
       ON CONFLICT (tenant_id, listing_id, source_event_id, event_type) DO NOTHING`,
      [randomUUID(), owner.tenantId, listing.id, owner.participantId, session.canonicalPhone, current.status, current.version + 1,
        sourceEventId, `mobile:${session.sessionId}`, JSON.stringify({ feeId: input.feeId }), now],
    );
  });
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

/**
 * Confirms the listing carries no other fees. The Homes domain treats an
 * explicit empty fee set as an exhaustive answer, so this is a real answer
 * rather than a missing field.
 */
export async function confirmHomesMobileListingNoFees(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { listingId: string; expectedVersion: number; sourceEventId?: string; now?: string },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  return await db.transaction(async (transaction) => {
    await findOwnedListing(transaction, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id }, true);
    const currentFees = await listHomesListingFees(transaction, scope);
    if (currentFees.length > 0) {
      throw new HomesListingsError(
        "invalid_request",
        "Remove the fees you added before confirming that there are no other fees.",
        400,
      );
    }
    await updateHomesListingDetails(transaction, {
      ...scope,
      expectedVersion: input.expectedVersion,
      feesConfirmed: true,
      sourceEventId: input.sourceEventId?.trim() || stableEventId("mobile-listing-no-fees", listing.id, {
        expectedVersion: input.expectedVersion,
      }),
      traceId: `mobile:${session.sessionId}`,
      now: input.now,
    });
    const updated = await findOwnedListing(transaction, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
    return await buildOwnerView(transaction, session, owner.participantId, updated);
  });
}

export async function setHomesMobileListingLocation(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: {
    listingId: string;
    expectedVersion: number;
    latitude: number;
    longitude: number;
    sourceEventId?: string;
    now?: string;
  },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  await withHomesListingsErrors(() => setHomesListingLocation(db, {
    ...scope,
    expectedVersion: input.expectedVersion,
    latitude: input.latitude,
    longitude: input.longitude,
    source: "whatsapp_pinned_location",
    sourceEventId: input.sourceEventId?.trim() || stableEventId("mobile-listing-location", listing.id, {
      expectedVersion: input.expectedVersion,
      latitude: input.latitude,
      longitude: input.longitude,
    }),
    traceId: `mobile:${session.sessionId}`,
    now: input.now,
  }));
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

export async function addHomesMobileListingMedia(
  db: AppDatabase,
  storage: UploadStorage,
  session: HomesMobileListingsSession,
  input: {
    listingId: string;
    expectedVersion: number;
    classification: HomesListingMedia["classification"];
    clientMediaId: string;
    file: IncomingUploadFile;
    now?: string;
  },
): Promise<{ view: HomesMobileListingOwnerView; media: HomesMobileListingMediaView; duplicate: boolean }> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const clientMediaId = input.clientMediaId?.trim();
  if (!clientMediaId) throw new HomesListingsError("invalid_request", "A media reference is required.", 400);
  if (!["interior", "walkthrough", "exterior", "surroundings"].includes(input.classification)) {
    throw new HomesListingsError("invalid_request", "Choose interior, walkthrough, exterior or surroundings media.", 400);
  }
  if (input.file.data.byteLength > (input.file.contentType.startsWith("video/") ? HOMES_MAX_VIDEO_BYTES : HOMES_MAX_PHOTO_BYTES)) {
    throw new HomesListingsError("upload_denied", "That file is too large for a listing photo or walkthrough.", 413);
  }
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  const result = await withHomesListingsErrors(() => addHomesListingMedia(db, storage, {
    ...scope,
    expectedVersion: input.expectedVersion,
    classification: input.classification,
    provider: HOMES_MOBILE_LISTING_PROVIDER,
    providerMediaId: `${listing.id}:${clientMediaId}`,
    providerMessageId: clientMediaId,
    sourceEventId: `mobile-listing-media:${listing.id}:${clientMediaId}`,
    traceId: `mobile:${session.sessionId}`,
    file: input.file,
    now: input.now,
  }));
  const view = await buildOwnerView(db, session, owner.participantId, result.listing);
  return { view, media: mapMediaView(result.media), duplicate: result.duplicate };
}

/**
 * Removes a private draft media item. The Homes domain exposes no removal
 * service, so the lane performs the same audited transition the domain uses:
 * the media leaves the private draft set, the listing version moves, and any
 * pending publication confirmation is invalidated.
 */
export async function removeHomesMobileListingMedia(
  db: AppDatabase,
  storage: UploadStorage | undefined,
  session: HomesMobileListingsSession,
  input: { listingId: string; mediaId: string; sourceEventId?: string; now?: string },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const now = input.now ?? new Date().toISOString();
  const sourceEventId = input.sourceEventId?.trim() || `mobile-listing-media-removed:${listing.id}:${input.mediaId}`;
  let removedStorageKey: string | undefined;
  await db.transaction(async (transaction) => {
    const current = await findOwnedListing(transaction, {
      tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id,
    }, true);
    assertEditableDraft(current);
    const media = await transaction.queryOne<{ id: string; storage_key: string; status: string }>(
      "SELECT id, storage_key, status FROM homes_listing_media WHERE id = $1 AND tenant_id = $2 AND listing_id = $3 AND owner_participant_id = $4",
      [input.mediaId, owner.tenantId, listing.id, owner.participantId],
    );
    if (!media) throw new HomesListingsError("not_found", "That media is not available in your listing.", 404);
    removedStorageKey = media.storage_key;
    if (media.status === "removed") return;
    // Lets the cleanup remove the file when storage cannot do it now.
    await transaction.execute(
      "INSERT INTO homes_media_cleanup (storage_key,tenant_id,media_id,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [media.storage_key, owner.tenantId, media.id, now],
    );
    await transaction.execute(
      "UPDATE homes_listing_media SET status = 'removed', removed_at = $1 WHERE id = $2 AND tenant_id = $3 AND status <> 'removed'",
      [now, input.mediaId, owner.tenantId],
    );
    await transaction.execute(
      "UPDATE homes_listings SET status = 'draft', review_digest = NULL, version = version + 1, updated_at = $1 WHERE id = $2 AND status IN ('draft', 'review')",
      [now, listing.id],
    );
    await transaction.execute(
      "UPDATE platform_pending_confirmations SET status = 'invalidated', updated_at = $1 WHERE tenant_id = $2 AND domain = 'homes' AND subject_id = $3 AND status = 'awaiting_confirmation'",
      [now, owner.tenantId, listing.id],
    );
    await transaction.execute(
      `INSERT INTO homes_listing_events (
         id, tenant_id, listing_id, owner_participant_id, actor_id, event_type, from_status, to_status,
         listing_version, source_event_id, trace_id, metadata_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'listing_media_removed', $6, 'draft', $7, $8, $9, $10, $11)
       ON CONFLICT (tenant_id, listing_id, source_event_id, event_type) DO NOTHING`,
      [randomUUID(), owner.tenantId, listing.id, owner.participantId, session.canonicalPhone, current.status, current.version + 1,
        sourceEventId, `mobile:${session.sessionId}`, JSON.stringify({ mediaId: input.mediaId }), now],
    );
  });
  if (storage && removedStorageKey) {
    try {
      await storage.remove(removedStorageKey);
      await db.execute("DELETE FROM homes_media_cleanup WHERE storage_key=$1", [removedStorageKey]);
    } catch (error) {
      // The photo is removed from the listing. The cleanup removes the file later.
      if (!(error instanceof UploadStorageTimeoutError)) throw error;
    }
  }
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

export type HomesMobilePublicationReview = {
  listingId: string;
  version: number;
  reviewDigest: string;
  confirmationToken: string;
  summary: string;
  rentalCosts: RentalCostBreakdown;
  expiresAt: string;
  missingFields: string[];
  fees: HomesMobileListingFeeView[];
  media: HomesMobileListingMediaView[];
};

export async function stageHomesMobileListingReview(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { listingId: string; expectedVersion: number; expiresAt?: string; now?: string },
): Promise<HomesMobilePublicationReview> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  const now = input.now ?? new Date().toISOString();
  const expiresAt = input.expiresAt ?? new Date(Date.parse(now) + HOMES_MOBILE_DEFAULT_CONFIRMATION_MINUTES * 60_000).toISOString();
  const profile = await readListerProfile(db, owner.tenantId, listing.id);
  if (!profile && !await homesListingRelationshipConfirmed(db, scope)) {
    throw new HomesListingsError(
      "incomplete_listing",
      "Choose whether you are moving out, the landlord or an agent before you publish.",
      422,
    );
  }
  if (!listing.rentalCosts) throw new HomesListingsError("incomplete_listing", "Review and confirm the itemised rental costs before publishing.", 422);
  const staged = await withHomesListingsErrors(() => stageHomesListingPublication(db, {
    ...scope,
    expectedVersion: input.expectedVersion,
    expiresAt,
    sourceEventId: `mobile-listing-review:${listing.id}:v${input.expectedVersion}`,
    traceId: `mobile:${session.sessionId}`,
    now,
  }));
  const missingFields = await homesListingMissingFields(db, scope);
  return {
    listingId: staged.listing.id,
    version: staged.listing.version,
    reviewDigest: staged.listing.reviewDigest ?? "",
    confirmationToken: staged.token,
    summary: staged.summary,
    rentalCosts: publicRentalCostBreakdown(staged.listing.rentalCosts!),
    expiresAt,
    missingFields,
    fees: (await listHomesListingFees(db, scope)).map(mapFeeView),
    media: (await listHomesListingMedia(db, scope)).map(mapMediaView),
  };
}

export async function publishHomesMobileListing(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { listingId: string; confirmationToken: string; confirmationEventId?: string; now?: string },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  // A lost response must still show the owner's committed publication on retry.
  if (listing.status === "published") return await buildOwnerView(db, session, owner.participantId, listing);
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  const token = input.confirmationToken?.trim();
  if (!token) throw new HomesListingsError("invalid_request", "A reviewed publication confirmation is required.", 400);
  await withHomesListingsErrors(() => publishHomesListing(db, {
    ...scope,
    token,
    confirmationEventId: input.confirmationEventId?.trim() || `mobile-listing-publish:${listing.id}:${randomUUID()}`,
    traceId: `mobile:${session.sessionId}`,
    now: input.now,
  }));
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

export async function cancelHomesMobileListingReview(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { listingId: string; confirmationToken: string; sourceEventId?: string; now?: string },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  const token = input.confirmationToken?.trim();
  if (!token) throw new HomesListingsError("invalid_request", "A reviewed publication confirmation is required.", 400);
  await withHomesListingsErrors(() => cancelHomesListingPublication(db, {
    ...scope,
    token,
    sourceEventId: input.sourceEventId?.trim() || `mobile-listing-review-cancelled:${listing.id}:${randomUUID()}`,
    traceId: `mobile:${session.sessionId}`,
    now: input.now,
  }));
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

export async function withdrawHomesMobileListing(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  input: { listingId: string; sourceEventId?: string; now?: string },
): Promise<HomesMobileListingOwnerView> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const listing = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: input.listingId });
  const scope = homesMobileListingScope(session, listing, owner.participantId);
  await withHomesListingsErrors(() => withdrawHomesListing(db, {
    ...scope,
    sourceEventId: input.sourceEventId?.trim() || `mobile-listing-withdrawn:${listing.id}:${randomUUID()}`,
    traceId: `mobile:${session.sessionId}`,
    now: input.now,
  }));
  const updated = await findOwnedListing(db, { tenantId: owner.tenantId, ownerParticipantId: owner.participantId, listingId: listing.id });
  return await buildOwnerView(db, session, owner.participantId, updated);
}

export async function listHomesMobileListings(
  db: AppDatabase,
  session: HomesMobileListingsSession,
): Promise<HomesMobileListingSummary[]> {
  const owner = await resolveHomesMobileListingOwner(db, session);
  const rows = await db.query<ListingRow>(
    `SELECT ${LISTING_COLUMNS} FROM homes_listings
     WHERE tenant_id = $1 AND owner_participant_id = $2
     ORDER BY updated_at DESC, id DESC`,
    [owner.tenantId, owner.participantId],
  );
  const mediaRows = await db.query<{ listing_id: string; status: string; count: number }>(
    `SELECT listing_id, status, COUNT(*)::int AS count FROM homes_listing_media
     WHERE tenant_id = $1 AND owner_participant_id = $2 GROUP BY listing_id, status`,
    [owner.tenantId, owner.participantId],
  );
  const counts = new Map<string, { total: number; approved: number }>();
  for (const row of mediaRows) {
    const current = counts.get(row.listing_id) ?? { total: 0, approved: 0 };
    current.total += row.count;
    if (row.status === "approved") current.approved += row.count;
    counts.set(row.listing_id, current);
  }
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    apartmentType: row.apartment_type ?? undefined,
    areaLabel: row.area_label ?? undefined,
    rentMinorUnits: row.rent_minor_units === null ? undefined : Number(row.rent_minor_units),
    rentPeriod: row.rent_period ?? undefined,
    availabilityDate: row.availability_date ?? undefined,
    publishedAt: row.published_at ?? undefined,
    withdrawnAt: row.withdrawn_at ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    updatedAt: row.updated_at,
    mediaCount: counts.get(row.id)?.total ?? 0,
    approvedMediaCount: counts.get(row.id)?.approved ?? 0,
  }));
}

/**
 * Public projection of a published listing. Exact coordinates never appear and
 * only approved media is included, so a draft photo can never leak.
 */
export async function getHomesMobilePublishedListing(
  db: AppDatabase,
  input: { tenantId: string; listingId: string },
): Promise<HomesMobileListingPublicView | undefined> {
  const row = await db.queryOne<ListingRow>(
    `SELECT ${LISTING_COLUMNS} FROM homes_listings WHERE id = $1 AND tenant_id = $2 AND status = 'published' AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at > $3)`,
    [input.listingId, input.tenantId, new Date().toISOString()],
  );
  if (!row) return undefined;
  const scope: HomesListingScope = {
    tenantId: input.tenantId,
    actorId: "public",
    ownerParticipantId: await ownerParticipantIdFor(db, input.tenantId, input.listingId),
    listingId: input.listingId,
    conversationIdentity: await conversationIdentityFor(db, input.tenantId, input.listingId),
  };
  const media = await listHomesListingMedia(db, scope, "approved");
  return {
    ...publicListingFacts(row, await listHomesListingFees(db, scope)),
    media: media.map((item) => ({
      id: item.id,
      classification: item.classification,
      mediaType: item.mediaType,
      status: "approved" as const,
      originalName: item.originalName,
      contentType: item.contentType,
      byteSize: item.byteSize,
      createdAt: item.createdAt,
      ...(item.approvedAt ? { approvedAt: item.approvedAt } : {}),
    })),
  };
}

/** Browse cards in the order asked for: the same public projection, without reading the media browse never shows. */
export async function listHomesMobileBrowseCards(
  db: AppDatabase,
  input: { tenantId: string; listingIds: string[] },
): Promise<HomesMobileListingPublicView[]> {
  if (!input.listingIds.length) return [];
  const rows = await db.query<ListingRow>(
    `SELECT ${LISTING_COLUMNS} FROM homes_listings WHERE id = ANY($1) AND tenant_id = $2 AND status = 'published' AND published_at IS NOT NULL AND (expires_at IS NULL OR expires_at > $3)`,
    [input.listingIds, input.tenantId, new Date().toISOString()],
  );
  const fees = await listHomesFeesByListing(db, input.tenantId, input.listingIds);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return input.listingIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [{ ...publicListingFacts(row, fees.get(id) ?? []), media: [] }] : [];
  });
}

function publicListingFacts(row: ListingRow, fees: HomesListingFee[]): Omit<HomesMobileListingPublicView, "media"> {
  return {
    id: row.id,
    status: "published",
    apartmentType: row.apartment_type ?? undefined,
    rentMinorUnits: row.rent_minor_units === null ? undefined : Number(row.rent_minor_units),
    currency: row.currency ?? undefined,
    rentPeriod: row.rent_period ?? undefined,
    rentPeriodsDueUpfront: row.rent_periods_due_upfront ?? undefined,
    ...(row.rental_costs_json ? { rentalCosts: publicRentalCostBreakdown(JSON.parse(row.rental_costs_json)) } : {}),
    feesConfirmed: Boolean(row.fees_confirmed),
    availabilityDate: row.availability_date ?? undefined,
    areaLabel: publicHomesAreaLabel(row.area_label),
    publishedAt: row.published_at ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    fees: fees.map(mapFeeView),
  };
}

async function ownerParticipantIdFor(db: AppDatabase, tenantId: string, listingId: string): Promise<string> {
  const row = await db.queryOne<{ owner_participant_id: string }>(
    "SELECT owner_participant_id FROM homes_listings WHERE id = $1 AND tenant_id = $2",
    [listingId, tenantId],
  );
  return row?.owner_participant_id ?? "";
}

async function conversationIdentityFor(db: AppDatabase, tenantId: string, listingId: string): Promise<string> {
  const row = await db.queryOne<{ conversation_identity: string }>(
    "SELECT conversation_identity FROM homes_listings WHERE id = $1 AND tenant_id = $2",
    [listingId, tenantId],
  );
  return row?.conversation_identity ?? "";
}

async function readListerProfile(
  db: AppDatabase,
  tenantId: string,
  listingId: string,
): Promise<{ listerRole: HomesListerRole; agencyName?: string } | undefined> {
  const row = await db.queryOne<ProfileRow>(
    "SELECT listing_id, lister_role, agency_name FROM homes_mobile_listing_profiles WHERE tenant_id = $1 AND listing_id = $2",
    [tenantId, listingId],
  );
  if (!row) return undefined;
  return { listerRole: row.lister_role, ...(row.agency_name ? { agencyName: row.agency_name } : {}) };
}

async function buildOwnerView(
  db: AppDatabase,
  session: HomesMobileListingsSession,
  ownerParticipantId: string,
  listing: HomesListing,
): Promise<HomesMobileListingOwnerView> {
  const scope: HomesListingScope = {
    tenantId: listing.tenantId,
    actorId: session.canonicalPhone,
    ownerParticipantId,
    listingId: listing.id,
    conversationIdentity: listing.conversationIdentity,
  };
  const fees = (await listHomesListingFees(db, scope)).map(mapFeeView);
  const media = (await listHomesListingMedia(db, scope)).map(mapMediaView);
  const missingFields = await homesListingMissingFields(db, scope);
  const profile = await readListerProfile(db, listing.tenantId, listing.id);
  const relationshipConfirmed = Boolean(profile) || await homesListingRelationshipConfirmed(db, scope);
  const relationship = await db.queryOne<{ label: string }>(`SELECT r.label FROM homes_mover_declarations d JOIN homes_listing_relationships r ON r.code=d.relationship_code
    WHERE d.tenant_id=$1 AND d.listing_id=$2 AND d.participant_id=$3 AND d.status IN ('declared','verified')
      AND NOT EXISTS (SELECT 1 FROM homes_mobile_listing_profiles p WHERE p.tenant_id=d.tenant_id AND p.listing_id=d.listing_id AND p.updated_at>d.updated_at)`, [listing.tenantId, listing.id, ownerParticipantId]);
  if (!relationshipConfirmed) missingFields.unshift("lister role");

  const steps = buildListingSteps({ listing, fees, media, missingFields, profile });
  const nextStep = steps.find((step) => !step.complete) ?? steps[steps.length - 1]!;
  return {
    id: listing.id,
    status: listing.status,
    version: listing.version,
    listerRole: profile?.listerRole,
    relationshipLabel: relationship?.label,
    agencyName: profile?.agencyName,
    apartmentType: listing.apartmentType,
    rentMinorUnits: listing.rentMinorUnits,
    currency: listing.currency,
    rentPeriod: listing.rentPeriod,
    rentPeriodsDueUpfront: listing.rentPeriodsDueUpfront,
    rentalCosts: listing.rentalCosts,
    feesConfirmed: listing.feesConfirmed,
    availabilityDate: listing.availabilityDate,
    areaLabel: listing.areaLabel,
    hasExactLocation: listing.latitude !== undefined && listing.longitude !== undefined,
    latitude: listing.latitude,
    longitude: listing.longitude,
    locationSource: listing.locationSource,
    reviewDigest: listing.reviewDigest,
    publishedAt: listing.publishedAt,
    withdrawnAt: listing.withdrawnAt,
    expiresAt: listing.expiresAt,
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
    fees,
    media,
    missingFields,
    steps,
    nextStep,
  };
}

function buildListingSteps(input: {
  listing: HomesListing;
  fees: HomesMobileListingFeeView[];
  media: HomesMobileListingMediaView[];
  missingFields: string[];
  profile?: { listerRole: HomesListerRole };
}): HomesListingDraftStep[] {
  const missing = new Set(input.missingFields);
  const liveMedia = input.media.filter((item) => item.status === "private_draft" || item.status === "approved");
  const hasInterior = liveMedia.some((item) => item.classification === "interior" || item.classification === "walkthrough");
  const hasExterior = liveMedia.some((item) => item.classification === "exterior" || item.classification === "surroundings");
  const definitions: Array<{ id: HomesListingDraftStepId; title: string; prompt: string; complete: boolean; missingField?: string }> = [
    {
      id: "role",
      title: "Who is listing",
      prompt: "Say whether you are moving out or listing as an agent.",
      complete: !missing.has("lister role") && !missing.has("listing relationship"),
    },
    {
      id: "apartment",
      title: "Apartment type",
      prompt: "Which type of apartment are you listing?",
      complete: !missing.has("apartment type"),
      missingField: "apartment type",
    },
    {
      id: "rent",
      title: "Rent",
      prompt: "Add the rent and how often it is due.",
      complete: !missing.has("rent and period") && !missing.has("rent periods due upfront"),
      missingField: "rent and period",
    },
    {
      id: "fees",
      title: "Total package",
      prompt: "Review rent, included charges and charges paid separately.",
      complete: !missing.has("associated fees") && !missing.has("cost breakdown review"),
      missingField: "associated fees",
    },
    {
      id: "availability",
      title: "Availability",
      prompt: "When does the apartment become available?",
      complete: !missing.has("availability date"),
      missingField: "availability date",
    },
    {
      id: "area",
      title: "Public area",
      prompt: "Give the neighbourhood or district guests will see.",
      complete: !missing.has("safe area label"),
      missingField: "safe area label",
    },
    {
      id: "location",
      title: "Exact location",
      prompt: "Pin the property. The exact location stays private.",
      complete: !missing.has("canonical location"),
      missingField: "canonical location",
    },
    {
      id: "media",
      title: "Photos and walkthrough",
      prompt: "Add interior, walkthrough, exterior and surroundings media.",
      complete: hasInterior && hasExterior,
      missingField: missing.has("interior photo or walkthrough") ? "interior photo or walkthrough" : "exterior or surroundings media",
    },
    {
      id: "review",
      title: "Review and publish",
      prompt: "Check every detail, then publish.",
      complete: input.missingFields.length === 0,
    },
  ];
  return definitions.map((step) => ({
    id: step.id,
    title: step.title,
    prompt: step.prompt,
    complete: step.complete,
    ...(step.missingField ? { missingField: step.missingField } : {}),
  }));
}

/**
 * The Homes domain only edits a draft or a staged review. A published or
 * terminal listing cannot change again.
 */
function assertEditableDraft(listing: HomesListing): void {
  if (listing.status !== "draft" && listing.status !== "review") {
    throw new HomesListingsError(
      "not_editable",
      `This listing is ${listing.status}. Start a new draft to list it again.`,
      409,
    );
  }
}

function mapFeeView(fee: HomesListingFee): HomesMobileListingFeeView {
  return {
    id: fee.id,
    label: fee.label,
    amountMinorUnits: fee.amountMinorUnits,
    currency: fee.currency,
    cadence: fee.cadence,
    dueTiming: fee.dueTiming,
    ...(fee.refundable !== undefined ? { refundable: fee.refundable } : {}),
    ...(fee.periodsDueUpfront !== undefined ? { periodsDueUpfront: fee.periodsDueUpfront } : {}),
  };
}

function mapMediaView(media: HomesListingMedia): HomesMobileListingMediaView {
  return {
    id: media.id,
    classification: media.classification,
    mediaType: media.mediaType,
    status: media.status,
    originalName: media.originalName,
    contentType: media.contentType,
    byteSize: media.byteSize,
    createdAt: media.createdAt,
    ...(media.approvedAt ? { approvedAt: media.approvedAt } : {}),
  };
}

function mapListingRow(row: ListingRow): HomesListing {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ownerParticipantId: row.owner_participant_id,
    conversationIdentity: row.conversation_identity,
    sourceRouteId: row.source_route_id,
    sourceEventId: row.source_event_id,
    status: row.status,
    ...(row.apartment_type ? { apartmentType: row.apartment_type } : {}),
    ...(row.rent_minor_units !== null ? { rentMinorUnits: Number(row.rent_minor_units) } : {}),
    ...(row.currency ? { currency: row.currency } : {}),
    ...(row.rent_period ? { rentPeriod: row.rent_period } : {}),
    ...(row.rent_periods_due_upfront !== null ? { rentPeriodsDueUpfront: row.rent_periods_due_upfront } : {}),
    ...(row.rental_costs_json ? { rentalCosts: JSON.parse(row.rental_costs_json) } : {}),
    feesConfirmed: Boolean(row.fees_confirmed),
    ...(row.availability_date ? { availabilityDate: row.availability_date } : {}),
    ...(row.latitude !== null ? { latitude: Number(row.latitude) } : {}),
    ...(row.longitude !== null ? { longitude: Number(row.longitude) } : {}),
    ...(row.location_source ? { locationSource: row.location_source } : {}),
    ...(row.area_label ? { areaLabel: row.area_label } : {}),
    version: Number(row.version),
    ...(row.review_digest ? { reviewDigest: row.review_digest } : {}),
    ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
    ...(row.published_at ? { publishedAt: row.published_at } : {}),
    ...(row.withdrawn_at ? { withdrawnAt: row.withdrawn_at } : {}),
    ...(row.rejected_at ? { rejectedAt: row.rejected_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export { getHomesListingOwned, homesListingReviewSummary };

/**
 * A stable event reference for an edit. The same edit replayed keeps the same
 * reference, so a retried request stays idempotent, while two different edits
 * never collapse into one.
 */
function stableEventId(prefix: string, listingId: string, payload: unknown): string {
  const digest = createHash("sha256").update(JSON.stringify(canonicalValue(payload))).digest("hex").slice(0, 32);
  return `${prefix}:${listingId}:${digest}`;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalValue(item)]),
  );
}
