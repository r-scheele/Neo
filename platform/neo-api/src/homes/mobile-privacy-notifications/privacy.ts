import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { canonicalParticipantPhoneKeyOf, withCanonicalParticipantLock } from "../../shared/identity";
import { withHomesCapabilityDispatchGate } from "../../shared/platform/homes-capability-dispatch";
import { deleteHomesParticipantData, HOMES_ERASURE_HOLD_RETAINED_RECORD } from "../homes-privacy";
import { confirmHomesSearchAction, stageHomesSearchAction } from "../homes-searches";
import { revokeHomesDeviceTokensForParticipant } from "./devices";
import { homesPrivacyRequestType, type HomesPrivacyRequestStatus, type HomesPrivacyRequestType } from "./types";

export type HomesPrivacySettings = {
  exactLocationVisible: boolean;
  contactVisibleAfterIntroduction: boolean;
  updatedAt?: string;
};

export type HomesPrivacyRequest = {
  id: string;
  requestType: HomesPrivacyRequestType;
  subjectId?: string;
  status: HomesPrivacyRequestStatus;
  deletedSummary: string;
  retainedRecords: string[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
};

type PrivacyRequestRow = {
  id: string; tenant_id: string; participant_id: string; request_type: HomesPrivacyRequestType; subject_id: string;
  status: HomesPrivacyRequestStatus; deleted_summary: string; retained_records: string; created_at: string;
  updated_at: string; completed_at: string | null; confirmation_token: string | null;
};

export function homesContactVisible(input: {
  owner?: boolean;
  staff?: boolean;
  introduced: boolean;
  contactVisibleAfterIntroduction: boolean;
}): boolean {
  return input.owner === true || input.staff === true || (input.introduced && input.contactVisibleAfterIntroduction);
}

export async function readHomesPrivacySettings(
  db: AppDatabase,
  input: { tenantId: string; participantId: string },
): Promise<HomesPrivacySettings> {
  const row = await db.queryOne<{ exact_location_visible: boolean; contact_visible_after_introduction: boolean; updated_at: string }>(
    "SELECT exact_location_visible, contact_visible_after_introduction, updated_at FROM homes_mobile_privacy_settings WHERE tenant_id = $1 AND participant_id = $2",
    [input.tenantId, input.participantId],
  );
  if (!row) return { exactLocationVisible: false, contactVisibleAfterIntroduction: true };
  return {
    exactLocationVisible: row.exact_location_visible,
    contactVisibleAfterIntroduction: row.contact_visible_after_introduction,
    updatedAt: row.updated_at,
  };
}

export async function updateHomesPrivacySettings(
  db: AppDatabase,
  input: {
    tenantId: string;
    participantId: string;
    exactLocationVisible?: boolean;
    contactVisibleAfterIntroduction?: boolean;
    now?: string;
  },
): Promise<HomesPrivacySettings> {
  return await db.transaction(async (transaction) => {
    // A disclosure and a privacy change serialize even before a settings row exists.
    const participant = await transaction.queryOne(
      "SELECT id FROM homes_participants WHERE tenant_id = $1 AND id = $2 AND erased_at IS NULL FOR NO KEY UPDATE",
      [input.tenantId, input.participantId],
    );
    if (!participant) throw new Error("Homes participant is unavailable.");
    const now = input.now ?? new Date().toISOString();
    const current = await readHomesPrivacySettings(transaction, input);
    const exactLocationVisible = input.exactLocationVisible ?? current.exactLocationVisible;
    const contactVisibleAfterIntroduction = input.contactVisibleAfterIntroduction ?? current.contactVisibleAfterIntroduction;
    await transaction.execute(
      `INSERT INTO homes_mobile_privacy_settings (tenant_id, participant_id, exact_location_visible, contact_visible_after_introduction, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, participant_id) DO UPDATE SET exact_location_visible = EXCLUDED.exact_location_visible,
         contact_visible_after_introduction = EXCLUDED.contact_visible_after_introduction, updated_at = EXCLUDED.updated_at`,
      [input.tenantId, input.participantId, exactLocationVisible, contactVisibleAfterIntroduction, now],
    );
    return { exactLocationVisible, contactVisibleAfterIntroduction, updatedAt: now };
  });
}

/**
 * The listing view a participant is allowed to see.
 *
 * The public part never carries the exact coordinates or a phone number. The
 * exact location is only released to the owner, to staff and to a participant
 * whose introduction is complete, or when the owner chose to show it. The
 * contact number stays behind a completed introduction.
 */
export async function readHomesListingView(
  db: AppDatabase,
  input: { tenantId: string; listingId: string; participantId: string; isStaff?: boolean },
): Promise<{
  listingId: string;
  status: string;
  apartmentType?: string;
  areaLabel?: string;
  rentMinorUnits?: number;
  rentPeriod?: string;
  availabilityDate?: string;
  exactLocation: { latitude: number; longitude: number } | null;
  contact: { canonicalPhone: string | null; visible: boolean; basis: string };
}> {
  const listing = await db.queryOne<{
    id: string; status: string; apartment_type: string | null; area_label: string | null; rent_minor_units: string | number | null;
    rent_period: string | null; availability_date: string | null; latitude: string | number | null; longitude: string | number | null;
    owner_participant_id: string;
  }>(
    `SELECT id, status, apartment_type, area_label, rent_minor_units, rent_period, availability_date, latitude, longitude, owner_participant_id
       FROM homes_listings WHERE id = $1 AND tenant_id = $2`,
    [input.listingId, input.tenantId],
  );
  if (!listing) throw new Error("Homes listing is not available in this tenant.");
  const owner = listing.owner_participant_id === input.participantId;
  const staff = input.isStaff === true;
  const introduced = await hasCompletedIntroduction(db, { tenantId: input.tenantId, listingId: listing.id, participantId: input.participantId });
  const ownerSettings = await readHomesPrivacySettings(db, { tenantId: input.tenantId, participantId: listing.owner_participant_id });
  const exactVisible = owner || staff || (introduced && ownerSettings.exactLocationVisible);
  const contactVisible = homesContactVisible({ owner, staff, introduced, contactVisibleAfterIntroduction: ownerSettings.contactVisibleAfterIntroduction });
  const contact = contactVisible
    ? await db.queryOne<{ canonical_phone: string }>("SELECT canonical_phone FROM homes_participants WHERE id = $1 AND tenant_id = $2", [listing.owner_participant_id, input.tenantId])
    : undefined;
  return {
    listingId: listing.id,
    status: listing.status,
    ...(listing.apartment_type ? { apartmentType: listing.apartment_type } : {}),
    ...(listing.area_label ? { areaLabel: listing.area_label } : {}),
    ...(listing.rent_minor_units !== null ? { rentMinorUnits: Number(listing.rent_minor_units) } : {}),
    ...(listing.rent_period ? { rentPeriod: listing.rent_period } : {}),
    ...(listing.availability_date ? { availabilityDate: listing.availability_date } : {}),
    exactLocation: exactVisible && listing.latitude !== null && listing.longitude !== null
      ? { latitude: Number(listing.latitude), longitude: Number(listing.longitude) }
      : null,
    contact: {
      canonicalPhone: contact?.canonical_phone ?? null,
      visible: contactVisible,
      basis: owner ? "owner" : staff ? "staff" : contactVisible && introduced ? "completed_introduction" : "not_authorized",
    },
  };
}

export async function listHomesPrivacyRequests(
  db: AppDatabase,
  input: { tenantId: string; participantId: string },
): Promise<HomesPrivacyRequest[]> {
  const rows = await db.query<PrivacyRequestRow>(
    "SELECT * FROM homes_privacy_requests WHERE tenant_id = $1 AND participant_id = $2 ORDER BY created_at DESC, id DESC",
    [input.tenantId, input.participantId],
  );
  return rows.map(mapPrivacyRequest);
}

/**
 * Opens a deletion request.
 *
 * A search deletion is staged through the canonical search rules, so the
 * participant reviews the exact search before it is deleted. A Homes
 * information deletion is opened first and carried out only after the
 * participant confirms it.
 */
export async function createHomesPrivacyRequest(
  db: AppDatabase,
  input: {
    tenantId: string;
    participantId: string;
    requestType: HomesPrivacyRequestType;
    subjectId?: string;
    sourceEventId: string;
    now?: string;
  },
): Promise<{ request: HomesPrivacyRequest; reviewSummary?: string; confirmationToken?: string }> {
  return db.withAdvisoryLock(`homes-privacy-request:${input.tenantId}:${input.participantId}:${input.sourceEventId}`, () => db.transaction(async (db) => {
  const requestType = homesPrivacyRequestType(input.requestType);
  if (!input.sourceEventId.trim()) throw new Error("Homes privacy request needs a source event.");
  const now = input.now ?? new Date().toISOString();
  const subjectId = input.subjectId ?? "";
  const existing = await db.queryOne<PrivacyRequestRow>(
    "SELECT * FROM homes_privacy_requests WHERE tenant_id = $1 AND participant_id = $2 AND request_type = $3 AND subject_id = $4 AND source_event_id = $5",
    [input.tenantId, input.participantId, requestType, subjectId, input.sourceEventId],
  );
  if (existing) return { request: mapPrivacyRequest(existing), ...(existing.confirmation_token ? { confirmationToken: existing.confirmation_token } : {}) };

  if (requestType === "search_deletion") {
    if (!subjectId) throw new Error("A search deletion request needs the search to delete.");
    const search = await db.queryOne<{ id: string; conversation_identity: string; status: string }>(
      "SELECT id, conversation_identity, status FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2 AND participant_id = $3",
      [subjectId, input.tenantId, input.participantId],
    );
    if (!search) throw new Error("Homes search is not available for this participant.");
    const scope = {
      tenantId: input.tenantId,
      actorId: `participant:${input.participantId}`,
      participantId: input.participantId,
      subscriptionId: search.id,
      conversationIdentity: search.conversation_identity,
    };
    const staged = await stageHomesSearchAction(db, {
      ...scope,
      action: "delete_search",
      expectedVersion: await currentSearchVersion(db, input.tenantId, search.id),
      sourceEventId: input.sourceEventId,
      traceId: `mobile:${input.sourceEventId}`,
      expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      now,
    });
    const request = await insertPrivacyRequest(db, {
      tenantId: input.tenantId,
      participantId: input.participantId,
      requestType,
      subjectId: search.id,
      sourceEventId: input.sourceEventId,
      confirmationToken: staged.token,
      now,
    });
    return { request, reviewSummary: staged.summary, confirmationToken: staged.token };
  }
  const request = await insertPrivacyRequest(db, {
    tenantId: input.tenantId,
    participantId: input.participantId,
    requestType,
    subjectId: "",
    sourceEventId: input.sourceEventId,
    now,
  });
  return { request };
  }));
}

/**
 * Carries out a deletion request the participant confirmed.
 *
 * The Homes information deletion keeps the records the platform must keep, so
 * the request ends in an honest state that names what stayed and why.
 */
const confirmingErasure = new WeakMap<AppDatabase, Map<string, Promise<HomesPrivacyRequest>>>();

export async function confirmHomesPrivacyRequest(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; requestId: string; confirmationEventId: string; now?: string },
): Promise<HomesPrivacyRequest> {
  const request = await db.queryOne<PrivacyRequestRow>(
    "SELECT * FROM homes_privacy_requests WHERE id = $1 AND tenant_id = $2 AND participant_id = $3",
    [input.requestId, input.tenantId, input.participantId],
  );
  if (!request) throw new Error("Homes privacy request is not available for this participant.");
  if (request.status === "completed" || request.status === "completed_with_retained_records") return mapPrivacyRequest(request);
  if (request.request_type === "search_deletion") return confirmHomesPrivacyRequestLocked(db, input);

  const key = JSON.stringify([input.tenantId, input.participantId, input.requestId]);
  let waiting = confirmingErasure.get(db);
  if (!waiting) confirmingErasure.set(db, waiting = new Map());
  const existing = waiting.get(key);
  if (existing) return existing;
  const operation = withHomesCapabilityDispatchGate(db, input.tenantId, [input.participantId], async () => {
    const participant = await db.queryOne<{ canonical_phone: string }>(
      "SELECT canonical_phone FROM homes_participants WHERE id = $1 AND tenant_id = $2",
      [input.participantId, input.tenantId],
    );
    const confirm = () => confirmHomesPrivacyRequestLocked(db, input);
    return participant && canonicalParticipantPhoneKeyOf(participant.canonical_phone)
      ? withCanonicalParticipantLock(db, participant.canonical_phone, confirm)
      : confirm();
  });
  waiting.set(key, operation);
  try { return await operation; } finally { waiting.delete(key); }
}

async function confirmHomesPrivacyRequestLocked(
  db: AppDatabase,
  input: { tenantId: string; participantId: string; requestId: string; confirmationEventId: string; now?: string },
): Promise<HomesPrivacyRequest> {
  return db.withAdvisoryLock(`homes-privacy-confirm:${input.tenantId}:${input.requestId}`, () => db.transaction(async (db) => {
  const now = input.now ?? new Date().toISOString();
  const row = await db.queryOne<PrivacyRequestRow>(
    "SELECT * FROM homes_privacy_requests WHERE id = $1 AND tenant_id = $2 AND participant_id = $3 FOR UPDATE",
    [input.requestId, input.tenantId, input.participantId],
  );
  if (!row) throw new Error("Homes privacy request is not available for this participant.");
  if (row.status === "completed" || row.status === "completed_with_retained_records") return mapPrivacyRequest(row);
  if (row.request_type === "search_deletion") {
    const search = await db.queryOne<{ id: string; conversation_identity: string }>(
      "SELECT id, conversation_identity FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2 AND participant_id = $3",
      [row.subject_id, input.tenantId, input.participantId],
    );
    if (!search) throw new Error("Homes search is not available for this participant.");
    await confirmHomesSearchAction(db, {
      tenantId: input.tenantId,
      actorId: `participant:${input.participantId}`,
      participantId: input.participantId,
      subscriptionId: search.id,
      conversationIdentity: search.conversation_identity,
      action: "delete_search",
      token: row.confirmation_token ?? "",
      confirmationEventId: input.confirmationEventId,
      traceId: `mobile:${input.confirmationEventId}`,
      now,
    });
    const updated = await db.execute(
      `UPDATE homes_privacy_requests SET status = 'completed', deleted_summary = $1, acknowledgement = $2,
         completed_at = $3, updated_at = $3 WHERE id = $4`,
      ["The search and its personal criteria were deleted.", input.confirmationEventId, now, row.id],
    );
    if (Number(updated.changes) !== 1) throw new Error("Homes privacy request could not be completed.");
    return await readPrivacyRequest(db, input.tenantId, row.id);
  }
  await revokeHomesDeviceTokensForParticipant(db, {
    tenantId: input.tenantId,
    participantId: input.participantId,
    reason: "homes_information_deleted",
    now,
  });
  const result = await deleteHomesParticipantData(db, {
    tenantId: input.tenantId,
    participantId: input.participantId,
    actorId: `participant:${input.participantId}`,
    sourceEventId: input.confirmationEventId,
    traceId: `mobile:${input.confirmationEventId}`,
    authority: { kind: "homes_privacy_request", requestId: row.id },
    now,
  });

  // Evidence of a report still held for the safety team goes when the hold is released.
  await db.execute(`DELETE FROM homes_listing_report_evidence WHERE tenant_id=$1 AND report_id IN
    (SELECT id FROM homes_listing_reports WHERE tenant_id=$1 AND reporter_participant_id=$2)
    AND report_id NOT IN (SELECT report_id FROM homes_privacy_erasure_holds WHERE tenant_id=$1 AND participant_id=$2 AND status='active')`, [input.tenantId,input.participantId]);
  const retained = [
    "Audit history of listing and search changes",
    "Homes event history kept for the platform record",
    "Records that belong to the other person in a match or an introduction",
    "Inspection requests, bookings and reports that belong to someone else, and staff notes on your listings. Any value in them that names your number is removed; an inspection quote you gave as an agent stays in the renter's records unless it names your number. Staff notes keep their wording with your number cut out",
    ...(result.holds > 0 ? [HOMES_ERASURE_HOLD_RETAINED_RECORD] : []),
  ];
  const summary = `Searches deleted: ${result.searchesDeleted}. Listings withdrawn: ${result.listingsWithdrawn}. Queued alerts suppressed: ${result.alertsSuppressed}. The Homes account phone was replaced with a non identifying value. Every signed in device, verification code, push registration and staff access was removed.`;
  await db.execute(
    `UPDATE homes_privacy_requests SET status = 'completed_with_retained_records', deleted_summary = $1, retained_records = $2,
       acknowledgement = $3, completed_at = $4, updated_at = $4 WHERE id = $5`,
    [summary, JSON.stringify(retained), input.confirmationEventId, now, row.id],
  );
  return await readPrivacyRequest(db, input.tenantId, row.id);
  }));
}

async function insertPrivacyRequest(
  db: AppDatabase,
  input: {
    tenantId: string;
    participantId: string;
    requestType: HomesPrivacyRequestType;
    subjectId: string;
    sourceEventId: string;
    confirmationToken?: string;
    now: string;
  },
): Promise<HomesPrivacyRequest> {
  const id = randomUUID();
  await db.execute(
    `INSERT INTO homes_privacy_requests (
       id, tenant_id, participant_id, request_type, subject_id, status, acknowledgement, deleted_summary,
       retained_records, source_event_id, confirmation_token, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, 'received', '', '', '[]', $6, $7, $8, $8)
     ON CONFLICT (tenant_id, participant_id, request_type, subject_id, source_event_id) DO NOTHING`,
    [id, input.tenantId, input.participantId, input.requestType, input.subjectId, input.sourceEventId,
      input.confirmationToken ?? null, input.now],
  );
  const stored = await db.queryOne<PrivacyRequestRow>(
    "SELECT * FROM homes_privacy_requests WHERE tenant_id = $1 AND participant_id = $2 AND request_type = $3 AND subject_id = $4 AND source_event_id = $5",
    [input.tenantId, input.participantId, input.requestType, input.subjectId, input.sourceEventId],
  );
  if (!stored) throw new Error("Homes privacy request could not be read.");
  return mapPrivacyRequest(stored);
}

async function readPrivacyRequest(db: AppDatabase, tenantId: string, id: string): Promise<HomesPrivacyRequest> {
  const row = await db.queryOne<PrivacyRequestRow>("SELECT * FROM homes_privacy_requests WHERE id = $1 AND tenant_id = $2", [id, tenantId]);
  if (!row) throw new Error("Homes privacy request could not be read.");
  return mapPrivacyRequest(row);
}

async function currentSearchVersion(db: AppDatabase, tenantId: string, searchId: string): Promise<number> {
  const row = await db.queryOne<{ version: number }>("SELECT version FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2", [searchId, tenantId]);
  if (!row) throw new Error("Homes search is not available in this tenant.");
  return Number(row.version);
}

async function hasCompletedIntroduction(
  db: AppDatabase,
  input: { tenantId: string; listingId: string; participantId: string },
): Promise<boolean> {
  const row = await db.queryOne<{ id: string }>(
    `SELECT i.id FROM homes_introductions i
      WHERE i.tenant_id = $1 AND i.listing_id = $2 AND (i.seeker_participant_id = $3 OR i.lister_participant_id = $3) LIMIT 1`,
    [input.tenantId, input.listingId, input.participantId],
  );
  return !!row;
}


function mapPrivacyRequest(row: PrivacyRequestRow): HomesPrivacyRequest {
  return {
    id: row.id,
    requestType: row.request_type,
    ...(row.subject_id ? { subjectId: row.subject_id } : {}),
    status: row.status,
    deletedSummary: row.deleted_summary,
    retainedRecords: parseStringList(row.retained_records),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at ? { completedAt: row.completed_at } : {}),
  };
}

function parseStringList(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
