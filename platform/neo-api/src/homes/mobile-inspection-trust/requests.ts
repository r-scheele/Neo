import { inspectionMutation } from "./mutation";
import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { cutHeldNumbersFromStaffText } from "../homes-privacy";
import { publicHomesAreaLabel } from "../homes-listings";
import { inspectionBadRequest, inspectionConflict, inspectionForbidden, inspectionNotFound, requireRole, requireActiveInspector } from "./authorization";
import { coversInspectionArea } from "./providers";
import { canInspectListing, getInspectionAgent, isAgentEligible, inspectionAgentQuotesPerRequest } from "./agents";
import { boundedText, isoTimestamp, optionalText, parseJsonArray } from "./support";
import type { InspectionAgentStatus, InspectionBooking, InspectionBookingStatus, InspectionQuote, InspectionRequest, InspectionRequestStatus, InspectionSlot, ResolvedInspectionActor } from "./types";

const QUOTE_VALID_HOURS = 24;

async function requireCurrentSupply(db: AppDatabase, tenantId: string, listingId: string, agentId: string, now: string): Promise<{ listingVersion: number; approvalExpiresAt: string; feeMinorUnits: number; scope: string; cancellationWindowHours: number; cancellationFeeMinorUnits: number }> {
  const listing = await db.queryOne<{ version: number; status: string; expires_at: string | null; area_label: string | null }>(
    "SELECT version, status, expires_at, area_label FROM homes_listings WHERE tenant_id = $1 AND id = $2 FOR SHARE", [tenantId, listingId]);
  if (!listing || listing.status !== "published" || (listing.expires_at && Date.parse(listing.expires_at) <= Date.parse(now))) {
    throw inspectionConflict("This listing is no longer available for inspection.", "listing_unavailable");
  }
  const preferences = await db.queryOne<{ available: boolean; areas_json: string }>("SELECT p.available,p.areas_json FROM homes_inspection_provider_preferences p JOIN homes_inspection_agents a ON a.tenant_id=p.tenant_id AND a.participant_id=p.participant_id WHERE a.tenant_id=$1 AND a.id=$2", [tenantId, agentId]);
  if (preferences && !preferences.available) throw inspectionConflict("This provider has paused new inspections.", "agent_unavailable");
  const agent = await db.queryOne<{ status: InspectionAgentStatus; approved_at: string; approval_expires_at: string; city: string; service_area: string; services: string; inspection_fee_minor_units: string | number; scope_summary: string; cancellation_window_hours: number; cancellation_fee_minor_units: string | number }>(
    "SELECT status, approved_at, approval_expires_at, city, service_area, services, inspection_fee_minor_units, scope_summary, cancellation_window_hours, cancellation_fee_minor_units FROM homes_inspection_agents WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [tenantId, agentId]);
  if (!agent || !(preferences ? isAgentEligible({ status: agent.status, approvedAt: agent.approved_at, approvalExpiresAt: agent.approval_expires_at }, now) && parseJsonArray(agent.services).includes("listing_inspection") && coversInspectionArea(parseJsonArray(preferences.areas_json), listing.area_label) : canInspectListing({ status: agent.status, approvedAt: agent.approved_at, approvalExpiresAt: agent.approval_expires_at, city: agent.city, serviceArea: agent.service_area, services: parseJsonArray(agent.services) }, listing.area_label, now))) {
    throw inspectionConflict("This inspection agent is no longer eligible for this listing.", "agent_unavailable");
  }
  return {
    listingVersion: listing.version,
    approvalExpiresAt: agent.approval_expires_at,
    feeMinorUnits: Number(agent.inspection_fee_minor_units),
    scope: agent.scope_summary,
    cancellationWindowHours: agent.cancellation_window_hours,
    cancellationFeeMinorUnits: Number(agent.cancellation_fee_minor_units),
  };
}

type RequestRow = {
  id: string;
  tenant_id: string;
  listing_id: string;
  listing_version: number;
  requester_participant_id: string;
  agent_id: string | null;
  status: string;
  scope: string;
  note: string | null;
  quote_fee_minor_units: string | number | null;
  currency: string | null;
  quote_scope: string | null;
  quote_cancellation_window_hours: number | null;
  quote_cancellation_fee_minor_units: string | number | null;
  quote_version: number;
  quote_expires_at: string | null;
  chosen_slot_id: string | null;
  selected_offer_id: string | null;
  preferred_start: string | null;
  preferred_end: string | null;
  budget_minor_units: string | number | null;
  source_event_id: string;
  version: number;
  created_at: string;
  updated_at: string;
  listing_apartment_type?: string | null;
  listing_area_label?: string | null;
  listing_rent_minor_units?: string | number | null;
  listing_rent_period?: string | null;
  dispute_review_status?: "open" | "reviewing" | "resolved" | "dismissed" | null;
  dispute_review_reason?: string | null;
  dispute_escalated_at?: string | null;
  dispute_review_updated_at?: string | null;
};

const REQUEST_WITH_LISTING = `SELECT r.*, l.apartment_type AS listing_apartment_type, l.area_label AS listing_area_label,
  l.rent_minor_units AS listing_rent_minor_units, l.rent_period AS listing_rent_period,
  dispute.status AS dispute_review_status, dispute.reason AS dispute_review_reason,
  dispute.escalated_at AS dispute_escalated_at, dispute.updated_at AS dispute_review_updated_at
  FROM homes_inspection_requests r LEFT JOIN homes_listings l ON l.tenant_id = r.tenant_id AND l.id = r.listing_id
  LEFT JOIN LATERAL (
    SELECT report.status, report.escalated_at, report.updated_at,
      CASE WHEN report.status = 'reviewing' THEN report.escalation_reason ELSE NULL END AS reason
    FROM homes_inspection_events event JOIN homes_listing_reports report
      ON report.id = (event.metadata_json::jsonb ->> 'reportId') AND report.tenant_id = event.tenant_id
      AND report.listing_id = event.listing_id AND report.reporter_participant_id = r.requester_participant_id
    WHERE r.status = 'disputed' AND event.tenant_id = r.tenant_id AND event.request_id = r.id
      AND event.listing_id = r.listing_id AND event.event_type = 'inspection_disputed'
    ORDER BY event.created_at DESC, event.id DESC LIMIT 1
  ) dispute ON TRUE`;

type BookingRow = {
  id: string;
  tenant_id: string;
  request_id: string;
  agent_id: string;
  slot_id: string;
  listing_id: string;
  requester_participant_id: string;
  status: string;
  starts_at: string;
  ends_at: string;
  fee_minor_units: string | number;
  currency: string;
  cancellation_window_hours: number;
  cancellation_fee_minor_units: string | number;
  scope: string;
  confirmed_at: string;
  listing_version: number;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  cancellation_fee_applied_minor_units: string | number | null;
  version: number;
  created_at: string;
  updated_at: string;
};

type SlotRow = {
  id: string;
  tenant_id: string;
  agent_id: string;
  starts_at: string;
  ends_at: string;
  status: string;
  version: number;
};

function mapRequest(row: RequestRow): InspectionRequest {
  const quote: InspectionQuote | undefined = row.quote_fee_minor_units === null ? undefined : {
    feeMinorUnits: Number(row.quote_fee_minor_units),
    currency: "NGN",
    cancellationWindowHours: Number(row.quote_cancellation_window_hours ?? 0),
    cancellationFeeMinorUnits: Number(row.quote_cancellation_fee_minor_units ?? 0),
    scope: row.quote_scope ?? "",
    quoteVersion: row.quote_version,
    ...(row.quote_expires_at ? { expiresAt: row.quote_expires_at } : {}),
  };
  return {
    id: row.id,
    tenantId: row.tenant_id,
    listingId: row.listing_id,
    ...(row.listing_apartment_type !== undefined ? { listingSummary: {
      apartmentType: row.listing_apartment_type,
      areaLabel: publicHomesAreaLabel(row.listing_area_label) ?? null,
      rentMinorUnits: row.listing_rent_minor_units == null ? null : Number(row.listing_rent_minor_units),
      rentPeriod: row.listing_rent_period ?? null,
    } } : {}),
    requesterParticipantId: row.requester_participant_id,
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    status: row.status as InspectionRequestStatus,
    ...(row.dispute_review_status ? { disputeReview: {
      status: row.dispute_review_status,
      ...(row.dispute_review_reason ? { reason: row.dispute_review_reason } : {}),
      ...(row.dispute_escalated_at ? { escalatedAt: row.dispute_escalated_at } : {}),
      updatedAt: row.dispute_review_updated_at ?? row.updated_at,
    } } : {}),
    scope: row.scope,
    ...(row.preferred_start ? { preferredStart: row.preferred_start } : {}),
    ...(row.preferred_end ? { preferredEnd: row.preferred_end } : {}),
    ...(row.budget_minor_units == null ? {} : { budgetMinorUnits: Number(row.budget_minor_units) }),
    ...(row.selected_offer_id ? { selectedOfferId: row.selected_offer_id } : {}),
    ...(row.note ? { note: row.note } : {}),
    ...(quote ? { quote } : {}),
    ...(row.chosen_slot_id ? { chosenSlotId: row.chosen_slot_id } : {}),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapBooking(row: BookingRow): InspectionBooking {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    requestId: row.request_id,
    agentId: row.agent_id,
    slotId: row.slot_id,
    listingId: row.listing_id,
    requesterParticipantId: row.requester_participant_id,
    status: row.status as InspectionBookingStatus,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    feeMinorUnits: Number(row.fee_minor_units),
    currency: "NGN",
    cancellationWindowHours: row.cancellation_window_hours,
    cancellationFeeMinorUnits: Number(row.cancellation_fee_minor_units),
    scope: row.scope,
    confirmedAt: row.confirmed_at,
    ...(row.cancelled_at ? { cancelledAt: row.cancelled_at } : {}),
    ...(row.cancellation_reason ? { cancellationReason: row.cancellation_reason } : {}),
    ...(row.cancellation_fee_applied_minor_units !== null ? { cancellationFeeAppliedMinorUnits: Number(row.cancellation_fee_applied_minor_units) } : {}),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSlot(row: SlotRow): InspectionSlot {
  return { id: row.id, agentId: row.agent_id, startsAt: row.starts_at, endsAt: row.ends_at, status: row.status as InspectionSlot["status"], version: row.version };
}

async function inspectionEvent(
  db: AppDatabase,
  input: {
    tenantId: string;
    requestId: string;
    bookingId?: string;
    listingId: string;
    actorParticipantId?: string;
    actorRole: "requester" | "inspection_agent" | "staff_operations" | "system";
    eventType: string;
    fromStatus?: string;
    toStatus?: string;
    version: number;
    sourceEventId: string;
    traceId: string;
    metadata?: Record<string, unknown>;
    now: string;
  },
): Promise<void> {
  await db.execute(
    `INSERT INTO homes_inspection_events (id, tenant_id, request_id, booking_id, listing_id, actor_participant_id, actor_role,
      event_type, from_status, to_status, version, source_event_id, trace_id, metadata_json, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING`,
    [randomUUID(), input.tenantId, input.requestId, input.bookingId ?? null, input.listingId, input.actorParticipantId ?? null, input.actorRole,
      input.eventType, input.fromStatus ?? null, input.toStatus ?? null, input.version, input.sourceEventId, input.traceId,
      JSON.stringify(input.metadata ?? {}), input.now],
  );
}

/**
 * Asks for an inspection of a listing.
 *
 * With an agent the request carries that agent's quote and waits for an
 * explicit confirmation. Without an agent it stays pending assignment, which
 * is what the app shows when no agent covers the listing.
 */
export async function requestInspection(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: {
    listingId: string;
    expectedListingVersion?: number;
    preferredStart?: string;
    preferredEnd?: string;
    budgetMinorUnits?: number;
    agentId?: string;
    scope: string;
    note?: string;
    sourceEventId: string;
    traceId: string;
    now?: string;
  },
): Promise<InspectionRequest> {
  return await inspectionMutation(db, actor, "requestInspection", input, async (db) => {
    requireRole(actor, "homes_user");
    if (!actor.participantId) throw inspectionForbidden("Sign in to request an inspection.");
    const now = input.now ?? new Date().toISOString();
    const scope = boundedText(input.scope, "Inspection scope", 1_000);
    const note = optionalText(input.note, "Inspection note", 1_000);
    const sourceEventId = boundedText(input.sourceEventId, "Source event", 200);
    const listing = await db.queryOne<{ id: string; status: string; area_label: string | null; version: number; expires_at: string | null }>(
      "SELECT id, status, area_label, version, expires_at FROM homes_listings WHERE tenant_id = $1 AND id = $2",
      [actor.tenantId, input.listingId],
    );
    if (!listing) throw inspectionNotFound("That listing was not found.");
    if (input.expectedListingVersion !== undefined && input.expectedListingVersion !== listing.version) throw inspectionConflict("The apartment changed. Review it before publishing your request.", "stale_listing");
    if (listing.status !== "published" || (listing.expires_at && Date.parse(listing.expires_at) <= Date.parse(now))) {
      throw inspectionConflict("A withdrawn, rejected or expired listing cannot be inspected.");
    }
    const existing = await db.queryOne<RequestRow>(
      "SELECT * FROM homes_inspection_requests WHERE tenant_id = $1 AND requester_participant_id = $2 AND source_event_id = $3",
      [actor.tenantId, actor.participantId, sourceEventId],
    );
    if (existing) {
      if (existing.listing_id !== input.listingId || existing.agent_id !== (input.agentId ?? null) || existing.scope !== scope || existing.note !== (note ?? null)) throw inspectionConflict("That request key was already used for different details.", "idempotency_conflict");
      return mapRequest(existing);
    }

    let agentId: string | undefined;
    let fee: number | undefined;
    let currency: "NGN" | undefined;
    let quoteScope: string | undefined;
    let window: number | undefined;
    let cancellationFee: number | undefined;
    let quoteExpiresAt: string | undefined;

    if (input.agentId) {
      if (await inspectionAgentQuotesPerRequest(db, actor.tenantId, input.agentId)) throw inspectionConflict("This inspector quotes each request. Publish your request and compare their submitted offer.");
      const supply = await requireCurrentSupply(db, actor.tenantId, listing.id, input.agentId, now);
      agentId = input.agentId;
      fee = supply.feeMinorUnits;
      currency = "NGN";
      quoteScope = supply.scope;
      window = supply.cancellationWindowHours;
      cancellationFee = supply.cancellationFeeMinorUnits;
      quoteExpiresAt = new Date(Date.parse(now) + QUOTE_VALID_HOURS * 3_600_000).toISOString();
    }

    const preferredStart = input.preferredStart ? isoTimestamp(input.preferredStart, "Preferred start") : null;
    const preferredEnd = input.preferredEnd ? isoTimestamp(input.preferredEnd, "Preferred end") : null;
    if (!!preferredStart !== !!preferredEnd || (preferredStart && preferredEnd && (preferredStart <= now || preferredEnd <= preferredStart))) throw inspectionBadRequest("Choose a future preferred start and end.");
    if (input.budgetMinorUnits !== undefined && (!Number.isSafeInteger(input.budgetMinorUnits) || input.budgetMinorUnits < 0 || input.budgetMinorUnits > 500_000_000)) throw inspectionBadRequest("Enter a valid budget in minor units.");
    const id = randomUUID();
    await db.execute(
      `INSERT INTO homes_inspection_requests (id, tenant_id, listing_id, listing_version, requester_participant_id, agent_id, status, scope, note,
        quote_fee_minor_units, currency, quote_scope, quote_cancellation_window_hours, quote_cancellation_fee_minor_units, quote_version,
        quote_expires_at, source_event_id, version, created_at, updated_at)
       VALUES ($1,$2,$3,$17,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1,$14,$15,1,$16,$16)`,
      [id, actor.tenantId, listing.id, actor.participantId, agentId ?? null, agentId ? "awaiting_confirmation" : "pending_assignment", scope, note ?? null,
        fee ?? null, currency ?? null, quoteScope ?? null, window ?? null, cancellationFee ?? null, quoteExpiresAt ?? null, sourceEventId, now, listing.version],
    );
    await db.execute("UPDATE homes_inspection_requests SET preferred_start=$1,preferred_end=$2,budget_minor_units=$3 WHERE id=$4", [preferredStart, preferredEnd, input.budgetMinorUnits ?? null, id]);
    const request = mapRequest((await db.queryOne<RequestRow>("SELECT * FROM homes_inspection_requests WHERE id = $1", [id]))!);
    await inspectionEvent(db, {
      tenantId: actor.tenantId, requestId: id, listingId: listing.id, actorParticipantId: actor.participantId, actorRole: "requester",
      eventType: "inspection_requested", toStatus: request.status, version: 1, sourceEventId, traceId: input.traceId,
      metadata: { agentId: agentId ?? null, quoted: Boolean(agentId) }, now,
  });
  return request;
  });
}

/** The open times of the agent a request quotes. */
export async function listRequestSlots(db: AppDatabase, actor: ResolvedInspectionActor, requestId: string, now?: string): Promise<InspectionSlot[]> {
  const request = await getInspectionRequest(db, actor, requestId);
  if (!request.agentId) return [];
  const at = now ?? new Date().toISOString();
  const rows = await db.query<SlotRow>(
    "SELECT * FROM homes_inspection_agent_slots WHERE tenant_id = $1 AND agent_id = $2 AND status = 'open' AND starts_at > $3 ORDER BY starts_at, id LIMIT 30",
    [actor.tenantId, request.agentId, at],
  );
  return rows.map(mapSlot);
}

export async function inspectionAssignmentDetails(db: AppDatabase, actor: ResolvedInspectionActor, requestId: string, agentId: string, now = new Date().toISOString()) {
  requireRole(actor, "staff_operations");
  const request = await getInspectionRequest(db, actor, requestId);
  if (request.status !== "pending_assignment") throw inspectionConflict("This request is no longer waiting for an agent.");
  if (request.preferredStart || await inspectionAgentQuotesPerRequest(db, actor.tenantId, agentId)) throw inspectionConflict("The renter must choose a submitted provider offer for this request.");
  const supply = await requireCurrentSupply(db, actor.tenantId, request.listingId, agentId, now);
  const captured = await db.queryOne<{ listing_version: number }>("SELECT listing_version FROM homes_inspection_requests WHERE tenant_id = $1 AND id = $2", [actor.tenantId, requestId]);
  if (captured?.listing_version !== supply.listingVersion) throw inspectionConflict("The listing changed. The renter needs to review it again.", "stale_quote");
  const agent = await getInspectionAgent(db, actor, agentId);
  if (!agent) throw inspectionNotFound("That inspection agent was not found.");
  return { request, agent, supply };
}

/** Staff offers recorded terms; only the requester can confirm a visit time. */
export async function assignInspectionAgent(db: AppDatabase, actor: ResolvedInspectionActor, input: { requestId: string; agentId: string; expectedAgentVersion: number; sourceEventId: string; traceId: string; now?: string }): Promise<InspectionRequest> {
  return await inspectionMutation(db, actor, "assignInspectionAgent", input, async transaction => {
    requireRole(actor, "staff_operations");
    await transaction.queryOne("SELECT id FROM homes_inspection_requests WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [actor.tenantId, input.requestId]);
    const now = input.now ?? new Date().toISOString();
    const { request, agent, supply } = await inspectionAssignmentDetails(transaction, actor, input.requestId, input.agentId, now);
    if (agent.version !== input.expectedAgentVersion) throw inspectionConflict("The agent's terms changed. Review the offer again.", "stale_quote");
    await transaction.execute(`UPDATE homes_inspection_requests SET agent_id = $1, status = 'awaiting_confirmation', quote_fee_minor_units = $2,
      currency = 'NGN', quote_scope = $3, quote_cancellation_window_hours = $4, quote_cancellation_fee_minor_units = $5,
      quote_version = quote_version + 1, quote_expires_at = $6, version = version + 1, updated_at = $7
      WHERE tenant_id = $8 AND id = $9 AND version = $10`,
      [agent.id, supply.feeMinorUnits, supply.scope, supply.cancellationWindowHours, supply.cancellationFeeMinorUnits,
        new Date(Date.parse(now) + QUOTE_VALID_HOURS * 3_600_000).toISOString(), now, actor.tenantId, request.id, request.version]);
    await inspectionEvent(transaction, { tenantId: actor.tenantId, requestId: request.id, listingId: request.listingId, actorRole: "staff_operations",
      eventType: "inspection_agent_offered", fromStatus: request.status, toStatus: "awaiting_confirmation", version: request.version + 1,
      sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: { agentId: agent.id }, now });
    return mapRequest((await transaction.queryOne<RequestRow>("SELECT * FROM homes_inspection_requests WHERE tenant_id = $1 AND id = $2", [actor.tenantId, request.id]))!);
  });
}

/**
 * Confirms a booking against the quote the guest read.
 *
 * A stale quote version, an expired quote or a taken slot is refused, so a
 * guest can never confirm a booking that is no longer what they saw.
 */
export async function confirmInspectionBooking(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { requestId: string; slotId: string; expectedQuoteVersion: number; sourceEventId: string; traceId: string; now?: string },
): Promise<{ request: InspectionRequest; booking: InspectionBooking }> {
  return await inspectionMutation(db, actor, "confirmInspectionBooking", input, async (db) => {
    requireRole(actor, "homes_user");
    if (!actor.participantId) throw inspectionForbidden("Sign in to confirm an inspection.");
    const now = input.now ?? new Date().toISOString();
    return await db.transaction(async (transaction) => {
      const row = await transaction.queryOne<RequestRow>(
        "SELECT * FROM homes_inspection_requests WHERE tenant_id = $1 AND id = $2 AND requester_participant_id = $3 FOR UPDATE",
        [actor.tenantId, input.requestId, actor.participantId],
      );
      if (!row) throw inspectionNotFound("That inspection request was not found.");
      if (row.status !== "awaiting_confirmation") throw inspectionConflict("This inspection request is not waiting for a confirmation.", "request_not_confirmable");
      if (row.quote_fee_minor_units === null || !row.agent_id) throw inspectionConflict("This inspection request has no quote to confirm.");
      if (row.quote_expires_at && Date.parse(row.quote_expires_at) <= Date.parse(now)) throw inspectionConflict("This quote has expired. Ask for a new one.", "quote_expired");
      if (row.quote_version !== input.expectedQuoteVersion) throw inspectionConflict("The quote changed. Read the new one before confirming.", "stale_quote");
      const supply = await requireCurrentSupply(transaction, actor.tenantId, row.listing_id, row.agent_id, now);
      if (supply.listingVersion !== row.listing_version) throw inspectionConflict("The listing changed. Ask for a new quote.", "stale_quote");
      // The quote the guest read must still be the agent's current terms.
      if (!row.selected_offer_id && (supply.feeMinorUnits !== Number(row.quote_fee_minor_units)
        || supply.scope !== (row.quote_scope ?? row.scope)
        || supply.cancellationWindowHours !== Number(row.quote_cancellation_window_hours ?? 0)
        || supply.cancellationFeeMinorUnits !== Number(row.quote_cancellation_fee_minor_units ?? 0))) {
        throw inspectionConflict("The price or the terms changed. Read the new quote before you confirm.", "stale_quote");
      }

      const slot = await transaction.queryOne<SlotRow>(
        "SELECT * FROM homes_inspection_agent_slots WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
        [actor.tenantId, input.slotId],
      );
      if (!slot || slot.agent_id !== row.agent_id) throw inspectionNotFound("That inspection time was not found.");
      if (slot.status !== "open") throw inspectionConflict("That inspection time was taken. Pick another one.", "slot_taken");
      if (Date.parse(slot.starts_at) <= Date.parse(now)) throw inspectionConflict("That inspection time has passed.", "slot_taken");
      if (Date.parse(slot.ends_at) > Date.parse(supply.approvalExpiresAt)) throw inspectionConflict("The agent approval does not cover this visit.", "agent_unavailable");
      await requireAgreedOfferTimes(transaction, actor.tenantId, row.id, slot);

      const bookingId = randomUUID();
      await transaction.execute(
        `INSERT INTO homes_inspection_bookings (id, tenant_id, request_id, agent_id, slot_id, listing_id, requester_participant_id,
          status, starts_at, ends_at, fee_minor_units, currency, cancellation_window_hours, cancellation_fee_minor_units, scope,
          confirmed_at, listing_version, version, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'confirmed',$8,$9,$10,'NGN',$11,$12,$13,$14,$15,1,$14,$14)`,
        [bookingId, actor.tenantId, row.id, row.agent_id, slot.id, row.listing_id, row.requester_participant_id, slot.starts_at, slot.ends_at,
          Number(row.quote_fee_minor_units), Number(row.quote_cancellation_window_hours ?? 0), Number(row.quote_cancellation_fee_minor_units ?? 0), row.quote_scope ?? row.scope, now, supply.listingVersion],
      );
      await transaction.execute("UPDATE homes_inspection_agent_slots SET status = 'booked', version = version + 1, updated_at = $1 WHERE id = $2 AND status = 'open'", [now, slot.id]);
      await transaction.execute(
        "UPDATE homes_inspection_requests SET status = 'confirmed', chosen_slot_id = $1, version = version + 1, updated_at = $2 WHERE id = $3 AND status = 'awaiting_confirmation'",
        [slot.id, now, row.id],
      );
      await inspectionEvent(transaction, {
        tenantId: actor.tenantId, requestId: row.id, bookingId, listingId: row.listing_id, actorParticipantId: actor.participantId, actorRole: "requester",
        eventType: "inspection_booking_confirmed", fromStatus: row.status, toStatus: "confirmed", version: row.version + 1,
        sourceEventId: input.sourceEventId, traceId: input.traceId, metadata: { slotId: slot.id, quoteVersion: row.quote_version, feeMinorUnits: Number(row.quote_fee_minor_units) }, now,
      });
      const request = mapRequest((await transaction.queryOne<RequestRow>("SELECT * FROM homes_inspection_requests WHERE id = $1", [row.id]))!);
      const booking = mapBooking((await transaction.queryOne<BookingRow>("SELECT * FROM homes_inspection_bookings WHERE id = $1", [bookingId]))!);
      return { request, booking };
  });
  });
}

/** Moves a confirmed booking to another open time of the same agent. */
async function requireAgreedOfferTimes(db: AppDatabase, tenantId: string, requestId: string, slot: SlotRow) {
  const agreement = await db.queryOne<{ report_due_at: string; preferred_start: string | null; preferred_end: string | null }>(
    `SELECT o.report_due_at,r.preferred_start,r.preferred_end FROM homes_inspection_requests r
      JOIN homes_inspection_offers o ON o.id=r.selected_offer_id AND o.tenant_id=r.tenant_id
      WHERE r.tenant_id=$1 AND r.id=$2`, [tenantId,requestId]);
  if (agreement && (slot.ends_at > agreement.report_due_at || (agreement.preferred_start && slot.starts_at < agreement.preferred_start)
    || (agreement.preferred_end && slot.ends_at > agreement.preferred_end))) {
    throw inspectionConflict("This visit would break the agreed time window or report deadline. Contact Homes staff to review the agreement.");
  }
}

export async function rescheduleInspectionBooking(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { bookingId: string; slotId: string; sourceEventId: string; traceId: string; now?: string },
): Promise<InspectionBooking> {
  return await inspectionMutation(db, actor, "rescheduleInspectionBooking", input, async (db) => {
    requireRole(actor, "homes_user");
    if (!actor.participantId) throw inspectionForbidden("Sign in to reschedule an inspection.");
    const now = input.now ?? new Date().toISOString();
    return await db.transaction(async (transaction) => {
      const booking = await transaction.queryOne<BookingRow>(
        "SELECT * FROM homes_inspection_bookings WHERE tenant_id = $1 AND id = $2 AND requester_participant_id = $3 FOR UPDATE",
        [actor.tenantId, input.bookingId, actor.participantId],
      );
      if (!booking) throw inspectionNotFound("That inspection booking was not found.");
      if (booking.status !== "confirmed" && booking.status !== "rescheduled") {
        throw inspectionConflict("This inspection can no longer be rescheduled.", "booking_not_reschedulable");
      }
      if (Date.parse(booking.starts_at) <= Date.parse(now)) throw inspectionConflict("This inspection has already started.", "booking_not_reschedulable");
      const supply = await requireCurrentSupply(transaction, actor.tenantId, booking.listing_id, booking.agent_id, now);
      const slot = await transaction.queryOne<SlotRow>("SELECT * FROM homes_inspection_agent_slots WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [actor.tenantId, input.slotId]);
      if (!slot || slot.agent_id !== booking.agent_id) throw inspectionNotFound("That inspection time was not found.");
      if (slot.status !== "open") throw inspectionConflict("That inspection time was taken. Pick another one.", "slot_taken");
      if (Date.parse(slot.starts_at) <= Date.parse(now)) throw inspectionConflict("That inspection time has passed.", "slot_taken");
      if (Date.parse(slot.ends_at) > Date.parse(supply.approvalExpiresAt)) throw inspectionConflict("The agent approval does not cover this visit.", "agent_unavailable");
      await requireAgreedOfferTimes(transaction, actor.tenantId, booking.request_id, slot);
      await transaction.execute("UPDATE homes_inspection_agent_slots SET status = 'open', version = version + 1, updated_at = $1 WHERE id = $2 AND status = 'booked'", [now, booking.slot_id]);
      await transaction.execute("UPDATE homes_inspection_agent_slots SET status = 'booked', version = version + 1, updated_at = $1 WHERE id = $2 AND status = 'open'", [now, slot.id]);
      await transaction.execute(
        "UPDATE homes_inspection_bookings SET status = 'rescheduled', slot_id = $1, starts_at = $2, ends_at = $3, version = version + 1, updated_at = $4 WHERE id = $5",
        [slot.id, slot.starts_at, slot.ends_at, now, booking.id],
      );
      await transaction.execute("UPDATE homes_inspection_requests SET chosen_slot_id = $1, version = version + 1, updated_at = $2 WHERE id = $3", [slot.id, now, booking.request_id]);
      await inspectionEvent(transaction, {
        tenantId: actor.tenantId, requestId: booking.request_id, bookingId: booking.id, listingId: booking.listing_id,
        actorParticipantId: actor.participantId, actorRole: "requester", eventType: "inspection_booking_rescheduled",
        fromStatus: booking.status, toStatus: "rescheduled", version: booking.version + 1, sourceEventId: input.sourceEventId, traceId: input.traceId,
        metadata: { fromSlotId: booking.slot_id, toSlotId: slot.id }, now,
      });
      return mapBooking((await transaction.queryOne<BookingRow>("SELECT * FROM homes_inspection_bookings WHERE id = $1", [booking.id]))!);
  });
  });
}

/**
 * Cancels a booking and records the fee the quote allows.
 *
 * Inside the cancellation window the fee is returned in full. Outside it the
 * quoted cancellation fee applies. This records the rule; it never charges.
 */
export async function cancelInspectionBooking(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { bookingId: string; expectedCancellationFeeMinorUnits: number; reason?: string; sourceEventId: string; traceId: string; now?: string },
): Promise<InspectionBooking> {
  return await inspectionMutation(db, actor, "cancelInspectionBooking", input, async (db) => {
    return await db.transaction(async (transaction) => {
      const booking = await transaction.queryOne<BookingRow>(
        "SELECT * FROM homes_inspection_bookings WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
        [actor.tenantId, input.bookingId],
      );
      if (!booking) throw inspectionNotFound("That inspection booking was not found.");
      const now = input.now ?? new Date().toISOString();
      const isRequester = !!actor.participantId && booking.requester_participant_id === actor.participantId;
      if (!isRequester && !actor.staffRole) throw inspectionForbidden("Only the guest who booked or Homes staff can cancel an inspection.");
      if (booking.status === "cancelled") throw inspectionConflict("This inspection is already cancelled.", "already_cancelled");
      if (booking.status === "completed") throw inspectionConflict("A finished inspection can no longer be cancelled.", "already_completed");
      if (!["confirmed", "rescheduled"].includes(booking.status) || Date.parse(booking.starts_at) <= Date.parse(now)) throw inspectionConflict("This inspection can no longer be cancelled.", "booking_not_cancellable");
      const typed = optionalText(input.reason, "Cancellation reason", 500) ?? "Cancelled by the guest.";
      // A staff reason is read by the renter and the agent and kept in the mutation-result cache:
      // it is cut of every held number first. The guest's own reason is participant text.
      const reason = isRequester ? typed : await cutHeldNumbersFromStaffText(transaction, actor.tenantId, typed);
      const hoursUntilStart = (Date.parse(booking.starts_at) - Date.parse(now)) / 3_600_000;
      const insideWindow = hoursUntilStart >= booking.cancellation_window_hours;
      const feeApplied = insideWindow ? 0 : Number(booking.cancellation_fee_minor_units);
      if (!Number.isSafeInteger(input.expectedCancellationFeeMinorUnits) || input.expectedCancellationFeeMinorUnits < 0) throw inspectionBadRequest("Review the current cancellation fee before cancelling.");
      if (input.expectedCancellationFeeMinorUnits !== feeApplied) throw inspectionConflict(`The cancellation fee changed to NGN ${(feeApplied / 100).toFixed(2)}. Refresh and review it before cancelling.`, "stale_cancellation_fee");
      await transaction.execute(
        "UPDATE homes_inspection_agent_slots SET status = 'cancelled', version = version + 1, updated_at = $1 WHERE id = $2 AND status IN ('booked','open')",
        [now, booking.slot_id],
      );
      await transaction.execute(
        `UPDATE homes_inspection_bookings SET status = 'cancelled', cancelled_at = $1, cancellation_reason = $2,
          cancellation_fee_applied_minor_units = $3, version = version + 1, updated_at = $4 WHERE id = $5`,
        [now, reason, feeApplied, now, booking.id],
      );
      await transaction.execute(
        "UPDATE homes_inspection_requests SET status = 'cancelled', version = version + 1, updated_at = $1 WHERE id = $2 AND status IN ('awaiting_confirmation','confirmed','in_progress')",
        [now, booking.request_id],
      );
      await inspectionEvent(transaction, {
        tenantId: actor.tenantId, requestId: booking.request_id, bookingId: booking.id, listingId: booking.listing_id,
        actorParticipantId: actor.participantId, actorRole: isRequester ? "requester" : "staff_operations", eventType: "inspection_booking_cancelled",
        fromStatus: booking.status, toStatus: "cancelled", version: booking.version + 1, sourceEventId: input.sourceEventId, traceId: input.traceId,
        metadata: { feeAppliedMinorUnits: feeApplied, insideCancellationWindow: insideWindow }, now,
      });
      return mapBooking((await transaction.queryOne<BookingRow>("SELECT * FROM homes_inspection_bookings WHERE id = $1", [booking.id]))!);
  });
  });
}

/** Quotes that ran out, and requests nobody confirmed, are closed. */
export async function expireStaleInspectionRequests(db: AppDatabase, tenantId: string, now = new Date().toISOString()): Promise<number> {
  return await db.transaction(async (transaction) => {
    const rows = await transaction.query<RequestRow>(
      "SELECT * FROM homes_inspection_requests WHERE tenant_id = $1 AND status = 'awaiting_confirmation' AND quote_expires_at IS NOT NULL AND quote_expires_at <= $2 FOR UPDATE",
      [tenantId, now],
    );
    let expired = 0;
    for (const row of rows) {
      const changed = await transaction.execute(
        "UPDATE homes_inspection_requests SET status = 'expired', version = version + 1, updated_at = $1 WHERE id = $2 AND status = 'awaiting_confirmation'",
        [now, row.id],
      );
      if (Number(changed.changes) !== 1) continue;
      expired += 1;
      await inspectionEvent(transaction, {
        tenantId, requestId: row.id, listingId: row.listing_id, actorRole: "system", eventType: "inspection_quote_expired",
        fromStatus: row.status, toStatus: "expired", version: row.version + 1, sourceEventId: `expire:${row.id}:${row.quote_expires_at}`,
        traceId: `homes-inspection-expiry:${row.id}`, metadata: {}, now,
      });
    }
    return expired;
  });
}

/** A request, its booking and its evidence, for the people allowed to see it. */
export async function getInspectionRequest(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  requestId: string,
): Promise<InspectionRequest> {
  const row = await db.queryOne<RequestRow>(`${REQUEST_WITH_LISTING} WHERE r.tenant_id = $1 AND r.id = $2`, [actor.tenantId, requestId]);
  if (!row) throw inspectionNotFound("That inspection request was not found.");
  if (!canSeeRequest(actor, row)) throw inspectionForbidden("You cannot see this inspection request.");
  if (!actor.staffRole && actor.participantId !== row.requester_participant_id) await requireActiveInspector(db, actor);
  return mapRequest(row);
}

export async function getInspectionBooking(db: AppDatabase, actor: ResolvedInspectionActor, bookingId: string): Promise<InspectionBooking> {
  const row = await db.queryOne<BookingRow>("SELECT * FROM homes_inspection_bookings WHERE tenant_id = $1 AND id = $2", [actor.tenantId, bookingId]);
  if (!row) throw inspectionNotFound("That inspection booking was not found.");
  if (!canSeeBooking(actor, row)) throw inspectionForbidden("You cannot see this inspection booking.");
  if (!actor.staffRole && actor.participantId !== row.requester_participant_id) await requireActiveInspector(db, actor);
  return mapBooking(row);
}

/** The booking of a request, for the people allowed to see it. */
export async function getInspectionBookingForRequest(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  requestId: string,
): Promise<InspectionBooking | undefined> {
  const request = await db.queryOne<{ id: string; requester_participant_id: string; agent_id: string | null }>(
    "SELECT id, requester_participant_id, agent_id FROM homes_inspection_requests WHERE tenant_id = $1 AND id = $2",
    [actor.tenantId, requestId],
  );
  if (!request) throw inspectionNotFound("That inspection request was not found.");
  if (!canSeeRequest(actor, request)) throw inspectionForbidden("You cannot see this inspection request.");
  if (!actor.staffRole && actor.participantId !== request.requester_participant_id) await requireActiveInspector(db, actor);
  const row = await db.queryOne<BookingRow>("SELECT * FROM homes_inspection_bookings WHERE tenant_id = $1 AND request_id = $2", [actor.tenantId, requestId]);
  return row ? mapBooking(row) : undefined;
}

export function canSeeRequest(actor: ResolvedInspectionActor, row: { requester_participant_id: string; agent_id: string | null }): boolean {
  if (actor.staffRole) return true;
  if (actor.participantId && row.requester_participant_id === actor.participantId) return true;
  if (actor.agentId && row.agent_id === actor.agentId) return true;
  return false;
}

export function canSeeBooking(actor: ResolvedInspectionActor, row: { requester_participant_id: string; agent_id: string }): boolean {
  if (actor.staffRole) return true;
  if (actor.participantId && row.requester_participant_id === actor.participantId) return true;
  if (actor.agentId && row.agent_id === actor.agentId) return true;
  return false;
}

/** The requests a person may see: their own, the agent's, or every one for staff. */
export async function listInspectionRequests(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { status?: InspectionRequestStatus; limit?: number } = {},
): Promise<InspectionRequest[]> {
  // A quote that ran out is closed before the list is read, so the state on
  // screen is the state in the records.
  await expireStaleInspectionRequests(db, actor.tenantId);
  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  const conditions: string[] = ["r.tenant_id = $1"];
  const params: unknown[] = [actor.tenantId];
  if (!actor.staffRole) {
    if (!actor.participantId) throw inspectionForbidden("Sign in to see inspection requests.");
    if (actor.agentId) await requireActiveInspector(db, actor);
    params.push(actor.participantId, actor.agentId ?? "");
    conditions.push(`(r.requester_participant_id = $2 OR (r.agent_id IS NOT NULL AND r.agent_id = $3))`);
  }
  if (input.status) {
    params.push(input.status);
    conditions.push(`r.status = $${params.length}`);
  }
  params.push(limit);
  const rows = await db.query<RequestRow>(
    `${REQUEST_WITH_LISTING} WHERE ${conditions.join(" AND ")} ORDER BY r.created_at DESC, r.id LIMIT $${params.length}`,
    params,
  );
  return rows.map(mapRequest);
}
