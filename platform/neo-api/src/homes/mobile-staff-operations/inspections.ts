import type { AppDatabase } from "../../shared/db";
import { canInspectListing, listInspectionAgentOperations, listInspectionAgentSlots, publishInspectionAgentSlots, registerInspectionAgent, INSPECTION_SERVICES } from "../mobile-inspection-trust/agents";
import { boundedInteger, boundedText, isoTimestamp } from "../mobile-inspection-trust/support";
import type { InspectionService, ResolvedInspectionActor } from "../mobile-inspection-trust/types";
import { assignInspectionAgent, inspectionAssignmentDetails, listInspectionRequests } from "../mobile-inspection-trust/requests";
import { recordPlatformAudit, recordStaffActionEvent } from "./audit";
import { requireStaffCapability } from "./capability";
import type { StaffActor } from "./types";

export function staffInspectionActor(actor: StaffActor): ResolvedInspectionActor {
  requireStaffCapability(actor, "canManageInspections");
  return { tenantId: actor.tenantId, staffUserId: actor.userId, staffRole: actor.role === "super_admin" ? "admin" : "operations", roles: ["staff_operations"] };
}

export async function staffInspectionAgents(db: AppDatabase, actor: StaffActor) {
  const agents = await listInspectionAgentOperations(db, staffInspectionActor(actor));
  return await Promise.all(agents.map(async agent => ({ ...agent, slots: await listInspectionAgentSlots(db, { tenantId: actor.tenantId, agentId: agent.id }) })));
}

export async function staffInspectionRequests(db: AppDatabase, actor: StaffActor) {
  const resolved = staffInspectionActor(actor);
  const [requests, agents] = await Promise.all([listInspectionRequests(db, resolved, { limit: 100 }), listInspectionAgentOperations(db, resolved)]);
  const now = new Date().toISOString();
  return requests.map(request => ({ ...request,
    listingLabel: [request.listingSummary?.apartmentType, request.listingSummary?.areaLabel].filter(Boolean).join(" · ") || "Apartment",
    eligibleAgentIds: agents.filter(agent => canInspectListing(agent, request.listingSummary?.areaLabel, now)).map(agent => agent.id),
  }));
}

export async function inspectionOffer(db: AppDatabase, actor: StaffActor, requestId: string, agentId: string, now?: string) {
  return await db.transaction(async transaction => {
    const { agent, supply } = await inspectionAssignmentDetails(transaction, staffInspectionActor(actor), requestId, agentId, now);
    return { agentVersion: String(agent.version), assignmentSummary: `Offer ${agent.displayName}, ${agent.city}, ${agent.serviceArea}: ₦${(supply.feeMinorUnits / 100).toLocaleString("en-NG")}. Scope: ${supply.scope}. Free cancellation until ${supply.cancellationWindowHours} hours before; later fee ₦${(supply.cancellationFeeMinorUnits / 100).toLocaleString("en-NG")}. The renter must confirm a time. No payment or visit is booked by this offer.` };
  });
}

function details(value: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw new Error("Inspection details could not be read. Review them again."); }
}

export function inspectionApproval(participantId: string, options: Record<string, string>, now: string): Omit<Parameters<typeof registerInspectionAgent>[2], "now"> {
  const value = details(options.profile);
  if (!Array.isArray(value.services) || !value.services.length || value.services.some(service => !INSPECTION_SERVICES.includes(service as InspectionService))) throw new Error("Choose a supported inspection service.");
  const approvedAt = isoTimestamp(value.approvedAt, "Approval start");
  const approvalExpiresAt = isoTimestamp(value.approvalExpiresAt, "Approval expiry");
  if (Date.parse(approvalExpiresAt) <= Date.parse(approvedAt)) throw new Error("Approval expiry must follow its start.");
  if (value.status !== "active" && value.status !== "paused") throw new Error("Choose active or paused approval.");
  if (value.status === "active" && Date.parse(approvalExpiresAt) <= Date.parse(now)) throw new Error("An active approval needs a future expiry.");
  if (value.feeCadence !== "per_inspection" && value.feeCadence !== "per_visit") throw new Error("Choose how often the fee is charged.");
  const languages = value.languages ?? [];
  if (!Array.isArray(languages) || languages.length > 10 || languages.some(language => typeof language !== "string" || !language.trim() || language.length > 80)) throw new Error("Use at most ten language names.");
  return {
    participantId, displayName: boundedText(value.displayName, "Inspector name", 120), city: boundedText(value.city, "City", 120),
    serviceArea: boundedText(value.serviceArea, "Service area", 400), services: [...new Set(value.services)] as InspectionService[], languages: languages as string[],
    inspectionFeeMinorUnits: boundedInteger(value.inspectionFeeMinorUnits, "Inspection fee", 0, 500_000_000), feeCadence: value.feeCadence,
    cancellationWindowHours: boundedInteger(value.cancellationWindowHours, "Free cancellation hours", 0, 720),
    cancellationFeeMinorUnits: boundedInteger(value.cancellationFeeMinorUnits, "Late cancellation fee", 0, 500_000_000),
    scopeSummary: boundedText(value.scopeSummary, "Inspection scope", 1000), approvalReference: boundedText(value.approvalReference, "Approval reference", 120),
    approvedAt, approvalExpiresAt, status: value.status,
  };
}

export function inspectionAvailability(options: Record<string, string>, now: string) {
  let values: unknown;
  try { values = JSON.parse(options.slots ?? "[]"); } catch { throw new Error("Visit times could not be read. Review them again."); }
  if (!Array.isArray(values) || !values.length || values.length > 20) throw new Error("Review between one and twenty visit times.");
  return values.map(value => {
    const startsAt = isoTimestamp(value?.startsAt, "Visit start"); const endsAt = isoTimestamp(value?.endsAt, "Visit end");
    if (Date.parse(startsAt) <= Date.parse(now) || Date.parse(endsAt) <= Date.parse(startsAt)) throw new Error("Choose a future start and a later end.");
    return { startsAt, endsAt };
  });
}

export function inspectionOperationSummary(action: string, subject: string, options: Record<string, string>, now: string) {
  if (action === "register_inspection_agent") {
    const profile = inspectionApproval("", options, now);
    return `Set ${profile.displayName} (${subject}): ${profile.status}; ${profile.city}, ${profile.serviceArea}; ${profile.services.join(", ")}; ₦${(profile.inspectionFeeMinorUnits / 100).toLocaleString("en-NG")} ${(profile.feeCadence ?? "per_inspection").replaceAll("_", " ")}. Free cancellation until ${profile.cancellationWindowHours} hours before; later fee ₦${((profile.cancellationFeeMinorUnits ?? 0) / 100).toLocaleString("en-NG")}. Scope: ${profile.scopeSummary}. Approval ${profile.approvalReference}: ${profile.approvedAt} to ${profile.approvalExpiresAt}. Languages: ${profile.languages?.join(", ") || "not stated"}. No payment is collected.`;
  }
  return `Publish ${subject}'s visit times: ${inspectionAvailability(options, now).map(slot => `${new Date(slot.startsAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })} to ${new Date(slot.endsAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })} WAT`).join("; ")}.`;
}

export async function applyStaffInspectionOperation(db: AppDatabase, actor: StaffActor, action: "register_inspection_agent" | "publish_inspection_slots" | "assign_inspection_agent", subjectId: string, subjectVersion: number, reason: string, options: Record<string, string>, context: { sourceEventId: string; traceId: string; now?: string }) {
  const resolved = staffInspectionActor(actor); const now = context.now ?? new Date().toISOString();
  const detail = action === "assign_inspection_agent"
    ? await assignInspectionAgent(db, resolved, { requestId: subjectId, agentId: options.agentId, expectedAgentVersion: Number(options.agentVersion), ...context, now })
    : action === "register_inspection_agent"
    ? await registerInspectionAgent(db, resolved, { ...inspectionApproval(subjectId, options, now), now })
    : await publishInspectionAgentSlots(db, resolved, { agentId: subjectId, slots: inspectionAvailability(options, now), now });
  const subjectType = action === "assign_inspection_agent" ? "homes_inspection_request" : "homes_inspection_agent";
  const auditSubjectId = Array.isArray(detail) ? subjectId : detail.id;
  await recordStaffActionEvent(db, { tenantId: actor.tenantId, actorUserId: actor.userId, actorRole: actor.role, actionType: action, subjectType, subjectId: auditSubjectId,
    reason, outcome: action === "assign_inspection_agent" ? "agent_offered" : action === "register_inspection_agent" ? "approval_recorded" : "availability_published", sourceEventId: context.sourceEventId, traceId: context.traceId, metadata: inspectionOperationRecord(detail), now });
  await recordPlatformAudit(db, actor, { action, entityType: subjectType, entityId: auditSubjectId, before: { version: subjectVersion }, after: inspectionOperationRecord(detail) });
  return { outcome: action === "assign_inspection_agent" ? "agent_offered" : action === "register_inspection_agent" ? "approval_recorded" : "availability_published" };
}

/**
 * What staff history and audit keep about an inspection operation: IDs, versions and status.
 * Profiles, names, scope and quote text stay on their own rows, which participant erasure clears.
 */
function inspectionOperationRecord(detail: { id: string; version: number; status: string } | Array<{ id: string }>): Record<string, unknown> {
  return Array.isArray(detail) ? { slotIds: detail.map((slot) => slot.id) } : { id: detail.id, version: detail.version, status: detail.status };
}
