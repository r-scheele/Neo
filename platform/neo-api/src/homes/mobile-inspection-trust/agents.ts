import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { inspectionBadRequest, inspectionConflict, inspectionForbidden, inspectionNotFound, requireStaff, requireRole } from "./authorization";
import { boundedInteger, boundedText, isoTimestamp, normalizeArea, optionalText, parseJsonArray, sha256 } from "./support";
import type { InspectionAgent, InspectionAgentCard, InspectionService, InspectionSlot, ResolvedInspectionActor } from "./types";

export const INSPECTION_SERVICES: readonly InspectionService[] = ["listing_inspection", "move_in_check", "condition_report", "fraud_screening"];

type AgentRow = {
  id: string;
  tenant_id: string;
  participant_id: string;
  display_name: string;
  status: string;
  city: string;
  service_area: string;
  services: string;
  languages: string;
  inspection_fee_minor_units: string | number;
  currency: string;
  fee_cadence: string;
  cancellation_window_hours: number;
  cancellation_fee_minor_units: string | number;
  scope_summary: string;
  approval_reference: string;
  approved_at: string;
  approval_expires_at: string;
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
  created_at: string;
  updated_at: string;
};

function mapAgent(row: AgentRow): InspectionAgent {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    participantId: row.participant_id,
    displayName: row.display_name,
    status: row.status as InspectionAgent["status"],
    city: row.city,
    serviceArea: row.service_area,
    services: parseJsonArray(row.services) as InspectionService[],
    languages: parseJsonArray(row.languages),
    inspectionFeeMinorUnits: Number(row.inspection_fee_minor_units),
    currency: "NGN",
    feeCadence: row.fee_cadence as InspectionAgent["feeCadence"],
    cancellationWindowHours: row.cancellation_window_hours,
    cancellationFeeMinorUnits: Number(row.cancellation_fee_minor_units),
    scopeSummary: row.scope_summary,
    approvalReference: row.approval_reference,
    approvedAt: row.approved_at,
    approvalExpiresAt: row.approval_expires_at,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSlot(row: SlotRow): InspectionSlot {
  return {
    id: row.id,
    agentId: row.agent_id,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    status: row.status as InspectionSlot["status"],
    version: row.version,
  };
}

/**
 * Registers an inspection agent from an authoritative record.
 *
 * Staff only: a guest can never add themselves to the supply. The agent
 * profile keeps a staff approval reference, never a document number.
 */
export async function registerInspectionAgent(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: {
    participantId: string;
    displayName: string;
    city: string;
    serviceArea: string;
    services: InspectionService[];
    languages?: string[];
    inspectionFeeMinorUnits: number;
    feeCadence?: "per_inspection" | "per_visit";
    cancellationWindowHours: number;
    cancellationFeeMinorUnits?: number;
    scopeSummary: string;
    approvalReference: string;
    approvedAt: string;
    approvalExpiresAt: string;
    status?: "active" | "paused";
    now?: string;
  },
): Promise<InspectionAgent> {
  requireStaff(actor);
  const participantId = boundedText(input.participantId, "Agent participant", 120);
  const participant = await db.queryOne<{ id: string }>(
    "SELECT id FROM homes_participants WHERE tenant_id = $1 AND id = $2",
    [actor.tenantId, participantId],
  );
  if (!participant) throw inspectionNotFound("That participant is not a Homes participant in this tenant.");
  const services = [...new Set(input.services ?? [])].filter((service) => INSPECTION_SERVICES.includes(service));
  if (services.length === 0) throw inspectionBadRequest("An inspection agent needs at least one supported service.");
  const fee = boundedInteger(input.inspectionFeeMinorUnits, "Inspection fee", 0, 500_000_000);
  const cancellationFee = boundedInteger(input.cancellationFeeMinorUnits ?? 0, "Cancellation fee", 0, 500_000_000);
  const window = boundedInteger(input.cancellationWindowHours, "Cancellation window", 0, 720);
  const scopeSummary = boundedText(input.scopeSummary, "Scope summary", 1_000);
  const now = input.now ?? new Date().toISOString();
  const approvedAt = isoTimestamp(input.approvedAt, "Approval date");
  const approvalExpiresAt = isoTimestamp(input.approvalExpiresAt, "Approval expiry");
  if (Date.parse(approvalExpiresAt) <= Date.parse(approvedAt)) throw inspectionBadRequest("Approval expiry must come after the approval date.");
  const existing = await db.queryOne<AgentRow>("SELECT * FROM homes_inspection_agents WHERE tenant_id = $1 AND participant_id = $2", [actor.tenantId, participantId]);
  if (existing) {
    const changed = await db.execute(
      `UPDATE homes_inspection_agents SET display_name = $1, city = $2, service_area = $3, services = $4, languages = $5,
        inspection_fee_minor_units = $6, fee_cadence = $7, cancellation_window_hours = $8, cancellation_fee_minor_units = $9,
        scope_summary = $10, approval_reference = $11, approved_at = $12, approval_expires_at = $13, status = $14,
        version = version + 1, updated_at = $15
       WHERE id = $16 AND tenant_id = $17 AND version = $18`,
      [
        boundedText(input.displayName, "Agent name", 120), boundedText(input.city, "Agent city", 120), boundedText(input.serviceArea, "Service area", 400),
        JSON.stringify(services), JSON.stringify(input.languages ?? []), fee, input.feeCadence ?? "per_inspection", window, cancellationFee,
        scopeSummary, boundedText(input.approvalReference, "Approval reference", 120), approvedAt, approvalExpiresAt, input.status ?? "active", now, existing.id, actor.tenantId, existing.version,
      ],
    );
    if (Number(changed.changes) !== 1) throw inspectionConflict("The inspection agent record changed while you were editing it.");
    // An open quote carries the old terms. Re-quote it so a guest cannot
    // confirm a price the agent no longer offers.
    await db.execute(
      `UPDATE homes_inspection_requests SET quote_fee_minor_units = $1, currency = 'NGN', quote_scope = $2,
        quote_cancellation_window_hours = $3, quote_cancellation_fee_minor_units = $4,
        quote_version = quote_version + 1, quote_expires_at = $5, version = version + 1, updated_at = $6
       WHERE tenant_id = $7 AND agent_id = $8 AND status = 'awaiting_confirmation' AND selected_offer_id IS NULL`,
      [fee, scopeSummary, window, cancellationFee, new Date(Date.parse(now) + 24 * 3_600_000).toISOString(), now, actor.tenantId, existing.id],
    );
    return mapAgent((await db.queryOne<AgentRow>("SELECT * FROM homes_inspection_agents WHERE id = $1", [existing.id]))!);
  }
  const id = randomUUID();
  await db.execute(
    `INSERT INTO homes_inspection_agents (id, tenant_id, participant_id, display_name, status, city, service_area, services, languages,
      inspection_fee_minor_units, currency, fee_cadence, cancellation_window_hours, cancellation_fee_minor_units, scope_summary,
      approval_reference, approved_at, approval_expires_at, version, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'NGN',$11,$12,$13,$14,$15,$16,$17,1,$18,$18)`,
    [id, actor.tenantId, participantId, boundedText(input.displayName, "Agent name", 120), input.status ?? "active", boundedText(input.city, "Agent city", 120),
      boundedText(input.serviceArea, "Service area", 400), JSON.stringify(services), JSON.stringify(input.languages ?? []), fee, input.feeCadence ?? "per_inspection",
      window, cancellationFee, boundedText(input.scopeSummary, "Scope summary", 1_000), boundedText(input.approvalReference, "Approval reference", 120),
      approvedAt, approvalExpiresAt, now],
  );
  return mapAgent((await db.queryOne<AgentRow>("SELECT * FROM homes_inspection_agents WHERE id = $1", [id]))!);
}

/** Publishes the times an agent is open for inspection. */
export async function publishInspectionAgentSlots(
  db: AppDatabase,
  actor: ResolvedInspectionActor,
  input: { agentId: string; slots: { startsAt: string; endsAt: string }[]; now?: string },
): Promise<InspectionSlot[]> {
  return await db.transaction(async (db) => {
    await db.queryOne("SELECT id FROM homes_inspection_agents WHERE tenant_id = $1 AND id = $2 FOR UPDATE", [actor.tenantId, input.agentId]);
  const agent = await getInspectionAgent(db, actor, input.agentId);
  if (!agent) throw inspectionNotFound("That inspection agent was not found.");
  const isAgentSelf = !!actor.participantId && actor.participantId === agent.participantId;
  if (!isAgentSelf && !actor.staffRole) {
    throw inspectionForbidden("Only the agent or Homes staff can publish inspection times.");
  }
  const now = input.now ?? new Date().toISOString();
  if (agent.status !== "active") throw inspectionConflict("Activate the inspector's approval before publishing visit times.");
  const created: InspectionSlot[] = [];
  for (const slot of input.slots ?? []) {
    const startsAt = isoTimestamp(slot.startsAt, "Slot start");
    const endsAt = isoTimestamp(slot.endsAt, "Slot end");
    if (Date.parse(endsAt) <= Date.parse(startsAt)) throw inspectionBadRequest("A slot must end after it starts.");
    if (Date.parse(startsAt) < Date.parse(agent.approvedAt) || Date.parse(endsAt) > Date.parse(agent.approvalExpiresAt)) {
      throw inspectionBadRequest("Visit times must fall within the inspector's approval dates.");
    }
    const existing = await db.queryOne<SlotRow>("SELECT * FROM homes_inspection_agent_slots WHERE tenant_id = $1 AND agent_id = $2 AND starts_at = $3 AND status IN ('open','held','booked')", [actor.tenantId, agent.id, startsAt]);
    if (existing) {
      if (existing.ends_at !== endsAt) throw inspectionConflict("That slot already has a different end time.");
      created.push(mapSlot(existing));
      continue;
    }
    if (Date.parse(startsAt) <= Date.parse(now)) throw inspectionBadRequest("An inspection slot must start in the future.");
    const overlap = await db.queryOne<{ id: string }>("SELECT id FROM homes_inspection_agent_slots WHERE tenant_id = $1 AND agent_id = $2 AND status IN ('open','held','booked') AND starts_at < $3 AND ends_at > $4 LIMIT 1", [actor.tenantId, agent.id, endsAt, startsAt]);
    if (overlap) throw inspectionConflict("That time overlaps another inspection slot.", "slot_overlap");
    const id = randomUUID();
    await db.execute(
      "INSERT INTO homes_inspection_agent_slots (id, tenant_id, agent_id, starts_at, ends_at, status, version, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,'open',1,$6,$6)",
      [id, actor.tenantId, agent.id, startsAt, endsAt, now],
    );
    created.push(mapSlot((await db.queryOne<SlotRow>("SELECT * FROM homes_inspection_agent_slots WHERE id = $1", [id]))!));
  }
  return created;
  });
}

export async function getInspectionAgent(db: AppDatabase, actor: ResolvedInspectionActor, agentId: string): Promise<InspectionAgent | undefined> {
  const row = await db.queryOne<AgentRow>("SELECT * FROM homes_inspection_agents WHERE tenant_id = $1 AND id = $2", [actor.tenantId, agentId]);
  return row ? mapAgent(row) : undefined;
}

export async function inspectionAgentsByParticipant(db: AppDatabase, tenantId: string, participantIds: string[]): Promise<Map<string, InspectionAgent>> {
  const rows = await db.query<AgentRow>("SELECT * FROM homes_inspection_agents WHERE tenant_id = $1 AND participant_id = ANY($2::text[])", [tenantId, participantIds]);
  return new Map(rows.map((row) => [row.participant_id, mapAgent(row)]));
}

export async function listInspectionAgentOperations(db: AppDatabase, actor: ResolvedInspectionActor): Promise<InspectionAgent[]> {
  requireStaff(actor);
  const rows = await db.query<AgentRow>("SELECT * FROM homes_inspection_agents WHERE tenant_id = $1 ORDER BY display_name, id LIMIT 100", [actor.tenantId]);
  return rows.map(mapAgent);
}

/** An agent may be offered only when the record is active, approved and unexpired. */
export function isAgentEligible(agent: { status: string; approvalExpiresAt: string; approvedAt?: string }, now: string): boolean {
  if (agent.status !== "active") return false;
  if (agent.approvedAt && Date.parse(agent.approvedAt) > Date.parse(now)) return false;
  if (Date.parse(agent.approvalExpiresAt) <= Date.parse(now)) return false;
  return true;
}

/**
 * An agent covers a listing when the listing area falls inside the agent's
 * service area, or the agent covers every area.
 */
export function agentCoversArea(agent: { city: string; serviceArea: string }, areaLabel: string | null | undefined): boolean {
  if (agent.serviceArea.split(",").some((token) => token.trim() === "*")) return true;
  const tokens = agent.serviceArea.split(",").map((token) => normalizeArea(token)).filter(Boolean);
  
  const location = (areaLabel ?? "").split(/\b(?:near|close to|beside|opposite|behind|next to|off|by)\b/i)[0];
  const components = location.split(",").map(normalizeArea).filter(Boolean);
  const district = components[0];
  if (!district) return false;
  const city = normalizeArea(agent.city);
  return tokens.some(token => token === district || (token === city && components.includes(city)));
}

export function canInspectListing(agent: Pick<InspectionAgent, "status" | "approvedAt" | "approvalExpiresAt" | "city" | "serviceArea"> & { services: readonly string[] }, areaLabel: string | null | undefined, now: string): boolean {
  return isAgentEligible(agent, now) && agent.services.includes("listing_inspection") && agentCoversArea(agent, areaLabel);
}

/**
 * The eligible agents for a listing, from the agent records only.
 *
 * A listing nobody covers returns an empty list, which the app shows as
 * "no inspection agents available". It never invents a name.
 */
export async function listEligibleInspectionAgents(
  db: AppDatabase,
  input: { tenantId: string; listingId: string; now?: string },
): Promise<InspectionAgentCard[]> {
  const now = input.now ?? new Date().toISOString();
  const listing = await db.queryOne<{ id: string; status: string; area_label: string | null }>(
    "SELECT id, status, area_label FROM homes_listings WHERE tenant_id = $1 AND id = $2",
    [input.tenantId, input.listingId],
  );
  if (!listing) throw inspectionNotFound("That listing was not found.");
  if (listing.status !== "published") {
    throw inspectionConflict("A withdrawn, rejected or expired listing cannot be inspected.");
  }
  const rows = await db.query<AgentRow>(
    "SELECT * FROM homes_inspection_agents WHERE tenant_id = $1 AND status = 'active' ORDER BY city, display_name, id",
    [input.tenantId],
  );
  const eligible: InspectionAgentCard[] = [];
  for (const row of rows) {
    const agent = mapAgent(row);
    if (!canInspectListing(agent, listing.area_label, now)) continue;
    const slots = await db.queryOne<{ count: string }>(
      "SELECT COUNT(*) AS count FROM homes_inspection_agent_slots WHERE tenant_id = $1 AND agent_id = $2 AND status = 'open' AND starts_at > $3",
      [input.tenantId, agent.id, now],
    );
    const rating = await agentRating(db, input.tenantId, agent.id);
    eligible.push({
      id: agent.id,
      displayName: agent.displayName,
      city: agent.city,
      serviceArea: agent.serviceArea,
      services: agent.services,
      languages: agent.languages,
      inspectionFeeMinorUnits: agent.inspectionFeeMinorUnits,
      currency: "NGN",
      feeCadence: agent.feeCadence,
      cancellationWindowHours: agent.cancellationWindowHours,
      cancellationFeeMinorUnits: agent.cancellationFeeMinorUnits,
      scopeSummary: agent.scopeSummary,
      approvalExpiresAt: agent.approvalExpiresAt,
      rating,
      openSlotCount: Number(slots?.count ?? 0),
    });
  }
  return eligible;
}

/** The rating comes from the agent's own finished inspections. */
async function agentRating(db: AppDatabase, tenantId: string, agentId: string): Promise<{ average: number | null; count: number }> {
  const row = await db.queryOne<{ average: string | null; count: string }>(
    `SELECT AVG(g.rating) AS average, COUNT(g.id) AS count
       FROM homes_inspection_agent_ratings g
      WHERE g.tenant_id = $1 AND g.agent_id = $2`,
    [tenantId, agentId],
  );
  return { average: row?.average ? Number(row.average) : null, count: Number(row?.count ?? 0) };
}

/** The open times of an agent, for the slot picker. */
export async function listInspectionAgentSlots(
  db: AppDatabase,
  input: { tenantId: string; agentId: string; now?: string; limit?: number },
): Promise<InspectionSlot[]> {
  const now = input.now ?? new Date().toISOString();
  const limit = boundedInteger(input.limit ?? 20, "Slot limit", 1, 60);
  const rows = await db.query<SlotRow>(
    "SELECT * FROM homes_inspection_agent_slots WHERE tenant_id = $1 AND agent_id = $2 AND status = 'open' AND starts_at > $3 ORDER BY starts_at, id LIMIT $4",
    [input.tenantId, input.agentId, now, limit],
  );
  return rows.map(mapSlot);
}

/** A stable digest of an agent's public card, used to detect drift. */
export function agentCardDigest(card: InspectionAgentCard): string {
  return sha256(JSON.stringify({ ...card, openSlotCount: undefined, rating: undefined }));
}

/** Approved applicants quote each job; the required legacy profile amount is not an offer. */
export async function inspectionAgentQuotesPerRequest(db: AppDatabase, tenantId: string, agentId: string): Promise<boolean> {
  return !!await db.queryOne("SELECT a.id FROM homes_inspection_agents a JOIN homes_inspection_applications p ON p.tenant_id=a.tenant_id AND p.participant_id=a.participant_id WHERE a.tenant_id=$1 AND a.id=$2 AND p.status='approved'", [tenantId,agentId]);
}
