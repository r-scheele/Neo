import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../shared/db";
import { cutHeldNumbersFromStaffText } from "../homes-privacy";
import { updateHomesNotificationPreference } from "../mobile-privacy-notifications/notifications";
import { homesAreaCatalog } from "../mobile-maps-details/area-catalog";
import { publicHomesAreaLabel } from "../homes-listings";
import { getInspectionAgent, isAgentEligible, INSPECTION_SERVICES, registerInspectionAgent } from "./agents";
import { inspectionBadRequest, inspectionConflict, inspectionForbidden, requireRole, requireStaff } from "./authorization";
import { inspectionMutation } from "./mutation";
import { boundedText, normalizeArea, parseJsonArray } from "./support";
import type { ResolvedInspectionActor } from "./types";

export type ProviderPreferences = { available: boolean; alerts: boolean; areas: string[]; version: number };
type PreferenceRow = { participant_id: string; available: boolean; alerts: boolean; areas_json: string; version: number };
const mapPreferences = (row: PreferenceRow): ProviderPreferences => ({ available: row.available, alerts: row.alerts, areas: parseJsonArray(row.areas_json), version: row.version });
export type InspectionApplication = { id: string; participant_id: string; display_name: string; experience: string; status: string; created_at: string };

export async function inspectionProviderProfile(db: AppDatabase, actor: ResolvedInspectionActor) {
  requireRole(actor, "homes_user");
  const agent = await db.queryOne<{ id: string }>("SELECT id FROM homes_inspection_agents WHERE tenant_id=$1 AND participant_id=$2", [actor.tenantId, actor.participantId]);
  const profile = agent ? await getInspectionAgent(db, actor, agent.id) : undefined;
  const application = await db.queryOne<InspectionApplication>("SELECT id,participant_id,display_name,experience,status,created_at FROM homes_inspection_applications WHERE tenant_id=$1 AND participant_id=$2", [actor.tenantId, actor.participantId]);
  const preferences = await providerPreferences(db, actor.tenantId, actor.participantId!);
  const catalog = await homesAreaCatalog(db, { tenantId: actor.tenantId, participantId: actor.participantId! });
  const areas = new Set(catalog.map(area => area.label));
  for (const area of catalog) {
    const city = area.label.split(",").at(-1)?.trim();
    if (city && publicHomesAreaLabel(city)) areas.add(city);
  }
  return { agent: profile ?? null, application: application ?? null, preferences, areas: [...areas].sort(), services: INSPECTION_SERVICES,
    approved: !!profile && isAgentEligible(profile, new Date().toISOString()), isStaff: actor.roles.includes("staff_operations"),
    payments: { liveCollectionEnabled: false, payoutsEnabled: false, reason: "Inspection recipient agreements and release/refund terms need approval. Saving a bank account does not approve payments." } };
}

export async function providerPreferences(db: AppDatabase, tenantId: string, participantId: string): Promise<ProviderPreferences> {
  const row = await db.queryOne<PreferenceRow>("SELECT * FROM homes_inspection_provider_preferences WHERE tenant_id=$1 AND participant_id=$2", [tenantId, participantId]);
  return row ? mapPreferences(row) : { available: false, alerts: false, areas: [], version: 0 };
}

export async function alertedProviderPreferences(db: AppDatabase, tenantId: string): Promise<Map<string, ProviderPreferences>> {
  const rows = await db.query<PreferenceRow>("SELECT * FROM homes_inspection_provider_preferences WHERE tenant_id=$1 AND available=TRUE AND alerts=TRUE", [tenantId]);
  return new Map(rows.map(row => [row.participant_id, mapPreferences(row)]));
}

export async function applyToInspect(db: AppDatabase, actor: ResolvedInspectionActor, input: { displayName: string; experience: string; sourceEventId: string }) {
  return inspectionMutation(db, actor, "applyToInspect", input, async tx => {
    requireRole(actor, "homes_user");
    const profile = await inspectionProviderProfile(tx, actor);
    if (profile.agent) throw inspectionConflict("Your existing inspector approval is managed by Homes staff.");
    const name = boundedText(input.displayName, "Your name", 120);
    const experience = boundedText(input.experience, "Relevant experience", 1000);
    await tx.execute(`INSERT INTO homes_inspection_applications(id,tenant_id,participant_id,display_name,experience,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,'awaiting_approval',$6,$6)
      ON CONFLICT(tenant_id,participant_id) DO UPDATE SET display_name=EXCLUDED.display_name,experience=EXCLUDED.experience,status='awaiting_approval',updated_at=EXCLUDED.updated_at`,
      [randomUUID(), actor.tenantId, actor.participantId, name, experience, new Date().toISOString()]);
    return inspectionProviderProfile(tx, actor);
  });
}

export async function saveProviderPreferences(db: AppDatabase, actor: ResolvedInspectionActor,
  input: ProviderPreferences & { sourceEventId: string }) {
  return inspectionMutation(db, actor, "saveProviderPreferences", input, async tx => {
    const profile = await inspectionProviderProfile(tx, actor);
    if (!profile.agent && !profile.application) throw inspectionForbidden("Apply to offer inspections first.");
    if (typeof input.available !== "boolean" || typeof input.alerts !== "boolean" || !Array.isArray(input.areas) || input.areas.length > 30) throw inspectionBadRequest("Choose availability, alerts and up to 30 areas.");
    const areas = [...new Set(input.areas)];
    if (areas.some(area => !profile.areas.includes(area) && !profile.preferences.areas.includes(area))) throw inspectionBadRequest("Choose a city or neighbourhood from the current area records.");
    const current = await providerPreferences(tx, actor.tenantId, actor.participantId!);
    if (current.version !== input.version) throw inspectionConflict("Your settings changed. Reload before saving.");
    const changed = await tx.execute(`INSERT INTO homes_inspection_provider_preferences(tenant_id,participant_id,available,alerts,areas_json,version,updated_at)
      VALUES($1,$2,$3,$4,$5,1,$6) ON CONFLICT(tenant_id,participant_id) DO UPDATE
      SET available=EXCLUDED.available,alerts=EXCLUDED.alerts,areas_json=EXCLUDED.areas_json,version=homes_inspection_provider_preferences.version+1,updated_at=EXCLUDED.updated_at
      WHERE homes_inspection_provider_preferences.version=$7`,
      [actor.tenantId, actor.participantId, input.available, input.alerts, JSON.stringify(areas), new Date().toISOString(), input.version]);
    if (Number(changed.changes) !== 1) throw inspectionConflict("Your settings changed. Reload before saving.");
    await updateHomesNotificationPreference(tx, { tenantId: actor.tenantId, participantId: actor.participantId!, kind: "inspection_opportunity", enabled: input.alerts });
    return inspectionProviderProfile(tx, actor);
  });
}

export async function reviewInspectionApplication(db: AppDatabase, actor: ResolvedInspectionActor, input: {
  applicationId: string; decision: "approve" | "reject"; approvalReference: string; approvalExpiresAt: string; sourceEventId: string;
}) {
  return inspectionMutation(db, actor, "reviewInspectionApplication", input, async tx => {
    requireStaff(actor);
    const application = await tx.queryOne<InspectionApplication>("SELECT * FROM homes_inspection_applications WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [actor.tenantId, input.applicationId]);
    if (!application || application.status !== "awaiting_approval") throw inspectionConflict("This application is no longer awaiting approval.");
    if (!["approve", "reject"].includes(input.decision)) throw inspectionBadRequest("Choose approve or reject.");
    const reference = await cutHeldNumbersFromStaffText(tx, actor.tenantId, boundedText(input.approvalReference, "Review reference", 120));
    if (input.decision === "approve") {
      const preferences = await providerPreferences(tx, actor.tenantId, application.participant_id);
      if (!preferences.areas.length) throw inspectionConflict("The applicant needs to choose areas first.");
      const now = new Date().toISOString();
      if (Date.parse(input.approvalExpiresAt) <= Date.parse(now)) throw inspectionBadRequest("Approval must expire in the future.");
      await registerInspectionAgent(tx, actor, { participantId: application.participant_id, displayName: application.display_name,
        city: preferences.areas[0]!.split(",").at(-1)!.trim(), serviceArea: preferences.areas.join(","), services: ["listing_inspection"],
        inspectionFeeMinorUnits: 0, cancellationWindowHours: 0, scopeSummary: "Apartment inspection with agreed findings and report. Fees are quoted for each request.",
        approvalReference: reference, approvedAt: now, approvalExpiresAt: input.approvalExpiresAt });
    }
    await tx.execute("UPDATE homes_inspection_applications SET status=$1,reviewed_by=$2,review_reference=$3,updated_at=$4 WHERE tenant_id=$5 AND id=$6",
      [input.decision === "approve" ? "approved" : "rejected", actor.staffUserId ?? actor.staffRole, reference, new Date().toISOString(), actor.tenantId, application.id]);
    return { reviewed: true };
  });
}

export function coversInspectionArea(areas: string[], area: string | null): boolean {
  const safe = publicHomesAreaLabel(area);
  if (!safe) return false;
  const whole = normalizeArea(safe);
  const city = normalizeArea(safe.split(",").at(-1));
  return areas.some(value => normalizeArea(value) === whole || (!value.includes(",") && normalizeArea(value) === city));
}
