import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../shared/db";
import { publicHomesAreaLabel } from "../homes-listings";
import { getInspectionAgent, inspectionAgentsByParticipant, isAgentEligible, publishInspectionAgentSlots } from "./agents";
import { inspectionBadRequest, inspectionConflict, inspectionForbidden, inspectionNotFound, hasRole, requireRole } from "./authorization";
import { inspectionMutation } from "./mutation";
import { alertedProviderPreferences, coversInspectionArea, providerPreferences, type ProviderPreferences } from "./providers";
import { confirmInspectionBooking, getInspectionRequest } from "./requests";
import { boundedInteger, boundedText, isoTimestamp } from "./support";
import type { InspectionAgent, ResolvedInspectionActor } from "./types";
import { INSPECTION_CHECKS } from "./types";

export type InspectionOffer = {
  id: string; tenant_id: string; request_id: string; agent_id: string; version: number; status: string;
  fee_minor_units: number | string; includes: string; slot_id: string; report_due_at: string;
  expense_minor_units: number | string; expense_description: string; cancellation_window_hours: number;
  cancellation_fee_minor_units: number | string; refund_terms: string; expires_at: string; created_at: string;
};
type OpportunityRow = { id: string; listing_id: string; requester_participant_id: string; owner_participant_id: string | null;
  area_label: string | null; apartment_type: string | null; preferred_start: string | null; preferred_end: string | null;
  budget_minor_units: string | number | null; scope: string; version: number; listing_version: number; current_listing_version: number | null; status: string;
  created_at: string; listing_open: boolean | null; arrangement_available: boolean | null; arrangement_listing_version: number | null; represented_by: string | null };
type OpportunityProvider = { participantId: string; agent: InspectionAgent | undefined; preferences: ProviderPreferences };

/**
 * The facts the rule needs, one row per request. Private notes, addresses and coordinates are never selected.
 * LIMIT 1 on unique keys keeps the joins as key lookups; without it Postgres scans every listing for a handful of requests.
 */
async function opportunityRows(db: AppDatabase, tenantId: string, now: string, requestIds: string[]) {
  return db.query<OpportunityRow>(`SELECT r.id,r.listing_id,r.requester_participant_id,r.preferred_start,r.preferred_end,r.budget_minor_units,r.scope,r.version,r.listing_version,r.status,r.created_at,
      l.area_label,l.apartment_type,l.owner_participant_id,l.version AS current_listing_version,(l.status='published' AND (l.expires_at IS NULL OR l.expires_at>$2)) AS listing_open,
      a.available AS arrangement_available,a.listing_version AS arrangement_listing_version,d.participant_id AS represented_by
    FROM (SELECT * FROM homes_inspection_requests WHERE tenant_id=$1 AND id=ANY($3::text[])) r
    LEFT JOIN LATERAL (SELECT * FROM homes_listings WHERE id=r.listing_id AND tenant_id=r.tenant_id LIMIT 1) l ON TRUE
    LEFT JOIN LATERAL (SELECT * FROM homes_inspection_arrangements WHERE tenant_id=r.tenant_id AND listing_id=r.listing_id LIMIT 1) a ON TRUE
    LEFT JOIN LATERAL (SELECT * FROM homes_mover_declarations WHERE tenant_id=r.tenant_id AND listing_id=r.listing_id AND status IN ('declared','verified') LIMIT 1) d ON TRUE
    ORDER BY r.created_at DESC,r.id`, [tenantId, now, requestIds]);
}

/** Half of the rule about the inspector. With requestAcceptsProvider this is the only copy: one request, the list and the alerts all use it. */
function providerCanOffer({ agent, preferences }: OpportunityProvider, now: string, alerts = false): boolean {
  return !!agent && isAgentEligible(agent, now) && agent.services.includes("listing_inspection") && preferences.available && (!alerts || preferences.alerts);
}

/** Half of the rule about the request, its listing and this inspector's independence from both. */
function requestAcceptsProvider(row: OpportunityRow, { participantId, preferences }: OpportunityProvider, now: string): boolean {
  return !!row.listing_open && row.status === "pending_assignment" && row.listing_version === row.current_listing_version
    && !(row.preferred_end && row.preferred_end <= now)
    && (row.arrangement_available === null || (row.arrangement_available && row.arrangement_listing_version === row.current_listing_version))
    && coversInspectionArea(preferences.areas, row.area_label)
    && row.owner_participant_id !== participantId && row.requester_participant_id !== participantId && row.represented_by !== participantId;
}

async function opportunityProvider(db: AppDatabase, tenantId: string, participantId: string): Promise<OpportunityProvider> {
  const agents = await inspectionAgentsByParticipant(db, tenantId, [participantId]);
  return { participantId, agent: agents.get(participantId), preferences: await providerPreferences(db, tenantId, participantId) };
}

export async function requireInspectionOpportunity(db: AppDatabase, actor: ResolvedInspectionActor, requestId: string, alerts = false) {
  requireRole(actor, "homes_user");
  await db.queryOne("SELECT id FROM homes_inspection_agents WHERE tenant_id=$1 AND participant_id=$2 FOR UPDATE", [actor.tenantId, actor.participantId]);
  const provider = await opportunityProvider(db, actor.tenantId, actor.participantId!);
  const now = new Date().toISOString();
  const [row] = await opportunityRows(db, actor.tenantId, now, [requestId]);
  if (!row || !provider.agent || !providerCanOffer(provider, now, alerts) || !requestAcceptsProvider(row, provider, now)) {
    throw inspectionForbidden("This request is not open for you to offer an independent inspection.");
  }
  return { row, agent: provider.agent };
}

export async function nearbyInspectionRequests(db: AppDatabase, actor: ResolvedInspectionActor) {
  const requests: ReturnType<typeof opportunityProjection>[] = [];
  if (!hasRole(actor, "homes_user")) return requests;
  let provider: OpportunityProvider | undefined;
  let cursor: { created_at: string; id: string } | undefined;
  while (requests.length < 100) {
    const page = await db.query<{ id: string; created_at: string }>(`SELECT id,created_at FROM homes_inspection_requests
      WHERE tenant_id=$1 AND status='pending_assignment' AND ($2::text IS NULL OR created_at<$2 OR (created_at=$2 AND id>$3))
      ORDER BY created_at DESC,id LIMIT 100`, [actor.tenantId,cursor?.created_at ?? null,cursor?.id ?? ""]);
    if (!page.length) break;
    provider ??= await opportunityProvider(db, actor.tenantId, actor.participantId!);
    const now = new Date().toISOString();
    if (!providerCanOffer(provider, now)) break;
    for (const row of await opportunityRows(db, actor.tenantId, now, page.map(request => request.id))) {
      if (requests.length < 100 && requestAcceptsProvider(row, provider, now)) requests.push(opportunityProjection(row));
    }
    if (page.length < 100) break;
    cursor = page.at(-1);
  }
  return requests;
}

/** Everyone who may be told about one open request, decided by the same rule from one read of each table. */
export async function inspectionAlertRecipients(db: AppDatabase, tenantId: string, requestId: string): Promise<string[]> {
  const preferences = await alertedProviderPreferences(db, tenantId);
  if (!preferences.size) return [];
  const agents = await inspectionAgentsByParticipant(db, tenantId, [...preferences.keys()]);
  const now = new Date().toISOString();
  const [row] = await opportunityRows(db, tenantId, now, [requestId]);
  if (!row) return [];
  return [...preferences].map(([participantId, settings]) => ({ participantId, agent: agents.get(participantId), preferences: settings }))
    .filter(provider => providerCanOffer(provider, now, true) && requestAcceptsProvider(row, provider, now)).map(provider => provider.participantId);
}

function opportunityProjection(row: OpportunityRow) {
  return { id: row.id, listingId: row.listing_id, area: publicHomesAreaLabel(row.area_label), apartmentType: row.apartment_type,
    preferredStart: row.preferred_start, preferredEnd: row.preferred_end, budgetMinorUnits: row.budget_minor_units == null ? null : Number(row.budget_minor_units),
    checks: INSPECTION_CHECKS.filter(check => row.scope.split(",").some(value => value.trim() === check)), service: "listing_inspection", version: row.version };
}

export async function inspectionOpportunity(db: AppDatabase, actor: ResolvedInspectionActor, requestId: string) {
  return opportunityProjection((await requireInspectionOpportunity(db, actor, requestId)).row);
}

export async function cancelOpenInspectionRequest(db: AppDatabase, actor: ResolvedInspectionActor, input: { requestId: string; expectedVersion: number; confirmed: boolean; sourceEventId: string }) {
  return inspectionMutation(db, actor, "cancelOpenInspectionRequest", input, async tx => {
    if (input.confirmed !== true) throw inspectionBadRequest("Confirm cancellation of this open request.");
    const row = await tx.queryOne<{ id: string; listing_id: string; version: number; status: string; requester_participant_id: string }>("SELECT * FROM homes_inspection_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [actor.tenantId,input.requestId]);
    if (!row || row.requester_participant_id !== actor.participantId) throw inspectionNotFound();
    if (row.status !== "pending_assignment" || row.version !== input.expectedVersion) throw inspectionConflict("This request changed or already has a booking. Review its current state.");
    await tx.execute("UPDATE homes_inspection_requests SET status='cancelled',version=version+1,updated_at=$1 WHERE tenant_id=$2 AND id=$3", [new Date().toISOString(),actor.tenantId,row.id]);
    await tx.execute("UPDATE homes_inspection_offers SET status='not_selected' WHERE tenant_id=$1 AND request_id=$2 AND status='submitted'", [actor.tenantId,row.id]);
    await offerEvent(tx,actor,row.id,row.listing_id,"inspection_request_withdrawn","",input.sourceEventId,"requester");
    return { cancelled: true };
  });
}

export async function submitInspectionOffer(db: AppDatabase, actor: ResolvedInspectionActor, input: {
  requestId: string; expectedVersion: number; feeMinorUnits: number; includes: string; startsAt: string; endsAt: string; reportDueAt: string;
  expenseMinorUnits: number; expenseDescription: string; cancellationWindowHours: number; cancellationFeeMinorUnits: number;
  refundTerms: string; expiresAt: string; confirmed: boolean; sourceEventId: string;
}) {
  return inspectionMutation(db, actor, "submitInspectionOffer", input, async tx => {
    if (input.confirmed !== true) throw inspectionBadRequest("Review and confirm your offer before submitting.");
    await tx.queryOne("SELECT id FROM homes_inspection_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [actor.tenantId, input.requestId]);
    const { row, agent } = await requireInspectionOpportunity(tx, actor, input.requestId);
    const previous = await tx.queryOne<InspectionOffer>("SELECT * FROM homes_inspection_offers WHERE tenant_id=$1 AND request_id=$2 AND agent_id=$3 ORDER BY version DESC LIMIT 1", [actor.tenantId, row.id, agent.id]);
    if ((previous?.version ?? 0) !== input.expectedVersion) throw inspectionConflict("Your offer changed. Read its latest version before revising.");
    const fee = boundedInteger(input.feeMinorUnits, "Service fee", 0, 500_000_000);
    const expense = boundedInteger(input.expenseMinorUnits, "Separate expenses", 0, 500_000_000);
    const cancellation = boundedInteger(input.cancellationFeeMinorUnits, "Cancellation fee", 0, fee + expense);
    const window = boundedInteger(input.cancellationWindowHours, "Cancellation window", 0, 720);
    const starts = isoTimestamp(input.startsAt, "Visit start");
    const ends = isoTimestamp(input.endsAt, "Visit end");
    const reportDue = isoTimestamp(input.reportDueAt, "Report delivery");
    const expiry = isoTimestamp(input.expiresAt, "Offer expiry");
    const now = new Date().toISOString();
    if (expiry <= now || expiry > starts || reportDue < ends || (row.preferred_start && starts < row.preferred_start) || (row.preferred_end && ends > row.preferred_end)) throw inspectionBadRequest("Offer times must fit the preferred window, expire before the visit and allow report delivery after the visit.");
    if (previous?.status === "submitted") await tx.execute("UPDATE homes_inspection_offers SET status='revised' WHERE id=$1", [previous.id]);
    await releaseUnusedOfferSlots(tx,actor.tenantId,agent.id);
    const existingSlot = await tx.queryOne("SELECT id FROM homes_inspection_agent_slots WHERE tenant_id=$1 AND agent_id=$2 AND starts_at=$3 AND status IN ('open','held','booked')", [actor.tenantId,agent.id,starts]);
    const slots = await publishInspectionAgentSlots(tx, actor, { agentId: agent.id, slots: [{ startsAt: starts, endsAt: ends }] });
    if (slots[0]?.status !== "open") throw inspectionConflict("That visit time is already committed.");
    if (!existingSlot) await tx.execute("UPDATE homes_inspection_agent_slots SET offer_managed=TRUE WHERE id=$1", [slots[0]!.id]);
    const id = randomUUID();
    await tx.execute(`INSERT INTO homes_inspection_offers(id,tenant_id,request_id,agent_id,version,status,fee_minor_units,includes,slot_id,report_due_at,
      expense_minor_units,expense_description,cancellation_window_hours,cancellation_fee_minor_units,refund_terms,expires_at,created_at)
      VALUES($1,$2,$3,$4,$5,'submitted',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [id, actor.tenantId, row.id, agent.id, (previous?.version ?? 0) + 1, fee, boundedText(input.includes, "What the fee includes", 1000), slots[0]!.id, reportDue,
        expense, expense ? boundedText(input.expenseDescription, "Expense details", 500) : "None", window, cancellation, boundedText(input.refundTerms, "Refund terms", 1000), expiry, now]);
    await offerEvent(tx, actor, row.id, row.listing_id, "inspection_offer_submitted", id, input.sourceEventId);
    return { offerId: id, version: (previous?.version ?? 0) + 1 };
  });
}

export async function listInspectionOffers(db: AppDatabase, actor: ResolvedInspectionActor, requestId?: string) {
  if (requestId) {
    const request = await getInspectionRequest(db, actor, requestId);
    if (!actor.staffRole && request.requesterParticipantId !== actor.participantId) throw inspectionForbidden("Only the renter and staff can compare received offers.");
  }
  const rows = await db.query<InspectionOffer & { display_name: string; approved_at: string; approval_expires_at: string; agent_status: string; starts_at: string; ends_at: string; rating_average: string | null; rating_count: string; experience: string | null }>(
    `SELECT o.*,a.display_name,a.status AS agent_status,a.approved_at,a.approval_expires_at,s.starts_at,s.ends_at,
      (SELECT AVG(r.rating) FROM homes_inspection_agent_ratings r WHERE r.tenant_id=o.tenant_id AND r.agent_id=o.agent_id) AS rating_average,
      (SELECT COUNT(*) FROM homes_inspection_agent_ratings r WHERE r.tenant_id=o.tenant_id AND r.agent_id=o.agent_id) AS rating_count,
      app.experience FROM homes_inspection_offers o JOIN homes_inspection_agents a ON a.id=o.agent_id AND a.tenant_id=o.tenant_id
      JOIN homes_inspection_agent_slots s ON s.id=o.slot_id AND s.tenant_id=o.tenant_id
      LEFT JOIN homes_inspection_applications app ON app.tenant_id=a.tenant_id AND app.participant_id=a.participant_id AND app.status='approved'
      WHERE o.tenant_id=$1 AND ${requestId ? "o.request_id=$2" : "a.participant_id=$2"} ORDER BY o.created_at DESC,o.version DESC`,
    [actor.tenantId, requestId ?? actor.participantId]);
  return rows.map(row => ({ ...row, fee_minor_units: Number(row.fee_minor_units), expense_minor_units: Number(row.expense_minor_units),
    cancellation_fee_minor_units: Number(row.cancellation_fee_minor_units), approved: isAgentEligible({ status: row.agent_status, approvedAt: row.approved_at, approvalExpiresAt: row.approval_expires_at }, new Date().toISOString()),
    rating: { average: row.rating_average === null ? null : Number(row.rating_average), count: Number(row.rating_count) },
    status: row.status === "submitted" && row.expires_at <= new Date().toISOString() ? "expired" : row.status }));
}

export async function withdrawInspectionOffer(db: AppDatabase, actor: ResolvedInspectionActor, input: { offerId: string; confirmed: boolean; sourceEventId: string }) {
  return inspectionMutation(db, actor, "withdrawInspectionOffer", input, async tx => {
    if (input.confirmed !== true) throw inspectionBadRequest("Confirm withdrawal.");
    const owned = await tx.queryOne<InspectionOffer>("SELECT o.* FROM homes_inspection_offers o JOIN homes_inspection_agents a ON a.id=o.agent_id AND a.tenant_id=o.tenant_id WHERE o.tenant_id=$1 AND o.id=$2 AND a.participant_id=$3", [actor.tenantId,input.offerId,actor.participantId]);
    if (!owned) throw inspectionNotFound();
    await tx.queryOne("SELECT id FROM homes_inspection_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [actor.tenantId,owned.request_id]);
    await tx.queryOne("SELECT id FROM homes_inspection_agents WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [actor.tenantId,owned.agent_id]);
    const offer = await tx.queryOne<InspectionOffer>("SELECT o.* FROM homes_inspection_offers o JOIN homes_inspection_agents a ON a.id=o.agent_id AND a.tenant_id=o.tenant_id WHERE o.tenant_id=$1 AND o.id=$2 AND a.participant_id=$3 FOR UPDATE OF o", [actor.tenantId, input.offerId, actor.participantId]);
    if (!offer || offer.status !== "submitted") throw inspectionConflict("This offer cannot be withdrawn.");
    await tx.execute("UPDATE homes_inspection_offers SET status='withdrawn' WHERE id=$1", [offer.id]);
    await releaseUnusedOfferSlots(tx,actor.tenantId,offer.agent_id);
    const request = await tx.queryOne<{ listing_id: string }>("SELECT listing_id FROM homes_inspection_requests WHERE id=$1 AND tenant_id=$2", [offer.request_id, actor.tenantId]);
    await offerEvent(tx, actor, offer.request_id, request!.listing_id, "inspection_offer_withdrawn", offer.id, input.sourceEventId);
    return { withdrawn: true };
  });
}

/** Caller holds this provider's lock; never remove staff availability or a commitment. */
async function releaseUnusedOfferSlots(db: AppDatabase, tenantId: string, agentId: string) {
  await db.execute(`UPDATE homes_inspection_agent_slots s SET status='cancelled',version=version+1,updated_at=$3
    WHERE s.tenant_id=$1 AND s.agent_id=$2 AND s.offer_managed=TRUE AND s.status='open'
      AND NOT EXISTS (SELECT 1 FROM homes_inspection_offers o WHERE o.tenant_id=s.tenant_id AND o.slot_id=s.id
        AND (o.status='selected' OR (o.status='submitted' AND o.expires_at>$3)))
      AND NOT EXISTS (SELECT 1 FROM homes_inspection_bookings b WHERE b.tenant_id=s.tenant_id AND b.slot_id=s.id
        AND b.status IN ('confirmed','rescheduled','in_progress'))`, [tenantId,agentId,new Date().toISOString()]);
}

export async function selectInspectionOffer(db: AppDatabase, actor: ResolvedInspectionActor, input: { requestId: string; offerId: string; expectedOfferVersion: number; expectedRequestVersion: number; confirmed: boolean; sourceEventId: string }) {
  return inspectionMutation(db, actor, "selectInspectionOffer", input, async tx => {
    if (input.confirmed !== true) throw inspectionBadRequest("Review and explicitly confirm the inspector, apartment, charges and terms.");
    const row = await tx.queryOne<{ id: string; status: string; version: number; requester_participant_id: string; listing_id: string }>("SELECT * FROM homes_inspection_requests WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [actor.tenantId, input.requestId]);
    if (!row || row.requester_participant_id !== actor.participantId) throw inspectionNotFound();
    if (row.status !== "pending_assignment" || row.version !== input.expectedRequestVersion) throw inspectionConflict("This request changed or already has an inspector.");
    const offer = await tx.queryOne<InspectionOffer>("SELECT * FROM homes_inspection_offers WHERE tenant_id=$1 AND request_id=$2 AND id=$3 FOR UPDATE", [actor.tenantId, row.id, input.offerId]);
    if (!offer || offer.status !== "submitted" || offer.version !== input.expectedOfferVersion || offer.expires_at <= new Date().toISOString()) throw inspectionConflict("This offer changed, expired or is no longer available.");
    const agent = await getInspectionAgent(tx, actor, offer.agent_id);
    if (!agent) throw inspectionConflict("The provider is unavailable.");
    const providerActor: ResolvedInspectionActor = { tenantId: actor.tenantId, participantId: agent.participantId, agentId: agent.id, roles: ["homes_user", "inspection_agent"] };
    await requireInspectionOpportunity(tx, providerActor, row.id);
    await tx.execute(`UPDATE homes_inspection_requests SET agent_id=$1,selected_offer_id=$2,status='awaiting_confirmation',quote_fee_minor_units=$3,
      currency='NGN',quote_scope=$4,quote_cancellation_window_hours=$5,quote_cancellation_fee_minor_units=$6,quote_version=$7,quote_expires_at=$8 WHERE id=$9 AND tenant_id=$10`,
      [offer.agent_id, offer.id, Number(offer.fee_minor_units) + Number(offer.expense_minor_units), offer.includes,
        offer.cancellation_window_hours, offer.cancellation_fee_minor_units, offer.version, offer.expires_at, row.id, actor.tenantId]);
    const booked = await confirmInspectionBooking(tx, actor, { requestId: row.id, slotId: offer.slot_id, expectedQuoteVersion: offer.version, sourceEventId: `${input.sourceEventId}:booking`, traceId: input.sourceEventId });
    await tx.execute("UPDATE homes_inspection_offers SET status=CASE WHEN id=$1 THEN 'selected' ELSE 'not_selected' END WHERE tenant_id=$2 AND request_id=$3 AND status='submitted'", [offer.id, actor.tenantId, row.id]);
    return booked;
  });
}

async function offerEvent(db: AppDatabase, actor: ResolvedInspectionActor, requestId: string, listingId: string, type: string, offerId: string, sourceEventId: string, role = "inspection_agent") {
  await db.execute(`INSERT INTO homes_inspection_events(id,tenant_id,request_id,listing_id,actor_participant_id,actor_role,event_type,version,source_event_id,trace_id,metadata_json,created_at)
    VALUES($1,$2,$3,$4,$5,$10,$6,1,$7,$7,$8,$9)`, [randomUUID(), actor.tenantId, requestId, listingId, actor.participantId, type, sourceEventId, JSON.stringify({ offerId }), new Date().toISOString(), role]);
}
