import { createHash, randomUUID } from "node:crypto";

import type { AppDatabase } from "../shared/db";
import {
  claimDomainConfirmation,
  completeDomainConfirmation,
  createDomainConfirmation,
  defineDomainConfirmationRegistration,
  findOpenDomainConfirmation,
} from "../shared/platform/domain-confirmation";
import { homesAccessSearchCapacity } from "./mobile-access-passes/access-pass-entitlements";
import { clearHomesJourneyConfirmations } from "./homes-privacy";
import { getOrCreateHomesParticipant, type HomesParticipant } from "./homes-listings";
import type { CanonicalParticipantContext } from "../shared/identity";
import { formatNaira, rentalBudgetLimits } from "./homes-costs";

export type HomesSearchStatus = "draft" | "active" | "paused" | "expired" | "deleted" | "completed";
export type HomesSearchSubscription = {
  flexibleMoveIn?: boolean;
  id: string;
  tenantId: string;
  participantId: string;
  conversationIdentity: string;
  sourceRouteId: string;
  sourceEventId: string;
  status: HomesSearchStatus;
  hardRequirements?: string;
  preferences?: string;
  apartmentType?: string;
  areaLabel?: string;
  referenceLatitude?: number;
  referenceLongitude?: number;
  referenceLocationSource?: "whatsapp_shared_location" | "whatsapp_pinned_location";
  referenceLocationEventId?: string;
  maxRentMinorUnits?: number;
  currency?: "NGN";
  maxRentPeriod?: "monthly" | "annual";
  maxUpfrontMinorUnits?: number;
  allowIncompleteCosts?: boolean;
  unresolvedBudgetMinorUnits?: number;
  feeTreatment?: "rent_only" | "rent_plus_disclosed_fees";
  moveInStart?: string;
  moveInEnd?: string;
  maxDistanceKm?: number;
  desiredTravelMinutes?: number;
  travelMode?: "driving" | "walking" | "transit";
  mobilityPreferenceConfirmed: boolean;
  notificationPreference?: "standard" | "instant";
  notificationConsent: boolean;
  notificationConsentAt?: string;
  notificationConsentEventId?: string;
  version: number;
  reviewDigest?: string;
  activatedAt?: string;
  pausedAt?: string;
  expiresAt?: string;
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type HomesSearchScope = {
  tenantId: string;
  actorId: string;
  participantId: string;
  subscriptionId: string;
  conversationIdentity: string;
};

export type HomesSearchAction = "activate_search" | "pause_search" | "resume_search" | "delete_search" | "complete_search";
type HomesSearchActionPayload = {
  subscriptionId: string;
  participantId: string;
  subscriptionVersion: number;
  reviewDigest: string;
  targetStatus: "active" | "paused" | "deleted" | "completed";
};

type SearchRow = {
  flexible_move_in?: boolean;
  id: string; tenant_id: string; participant_id: string; conversation_identity: string; source_route_id: string; source_event_id: string;
  hard_requirements: string | null; preferences: string | null; status: HomesSearchStatus; apartment_type: string | null; area_label: string | null; reference_latitude: string | number | null;
  reference_longitude: string | number | null; reference_location_source: HomesSearchSubscription["referenceLocationSource"] | null;
  reference_location_event_id: string | null; max_rent_minor_units: string | number | null; currency: "NGN" | null; max_rent_period: "monthly" | "annual" | null;
  max_upfront_minor_units: string | number | null;
  allow_incomplete_costs: boolean;
  unresolved_budget_minor_units: string | number | null;
  fee_treatment: HomesSearchSubscription["feeTreatment"] | null; move_in_start: string | null; move_in_end: string | null;
  max_distance_km: string | number | null; desired_travel_minutes: number | null; travel_mode: HomesSearchSubscription["travelMode"] | null;
  mobility_preference_confirmed: boolean;
  notification_preference: HomesSearchSubscription["notificationPreference"] | null; notification_consent: boolean;
  notification_consent_at: string | null; notification_consent_event_id: string | null; version: number; review_digest: string | null;
  activated_at: string | null; paused_at: string | null; expires_at: string | null; deleted_at: string | null; created_at: string; updated_at: string;
};

export const SEARCH_ACTIONS = defineDomainConfirmationRegistration<"homes", HomesSearchAction, HomesSearchActionPayload>({
  schemaVersion: "neo-domain-confirmation-registration-v1",
  domain: "homes",
  actionContractVersion: "neo-homes-search-actions-v1",
  codecs: Object.fromEntries(["activate_search", "pause_search", "resume_search", "delete_search", "complete_search"].map((action) => [action, {
    payloadSchemaVersion: "neo-homes-search-action-v1",
    validate(payload: HomesSearchActionPayload) {
      if (!payload?.subscriptionId || !payload.participantId || !Number.isInteger(payload.subscriptionVersion) || payload.subscriptionVersion < 1
        || !/^[a-f0-9]{64}$/.test(payload.reviewDigest) || !["active", "paused", "deleted", "completed"].includes(payload.targetStatus)) {
        throw new Error("Homes search action requires an exact participant, version, digest, and target state.");
      }
    },
  }])) as Record<HomesSearchAction, { payloadSchemaVersion: "neo-homes-search-action-v1"; validate(payload: HomesSearchActionPayload): void }>,
});

export async function createOrResumeHomesSearchDraft(
  db: AppDatabase,
  input: { tenantId: string; actorId: string; phoneNumber: string; conversationIdentity: string; sourceRouteId: string; sourceEventId: string; traceId: string; now?: string; canonical?: CanonicalParticipantContext; inboundEventId?: string },
): Promise<{ participant: HomesParticipant; subscription: HomesSearchSubscription; created: boolean }> {
  const participant = await getOrCreateHomesParticipant(db, input);
  const existing = await findHomesSearchDraft(db, { tenantId: input.tenantId, participantId: participant.id, conversationIdentity: input.conversationIdentity });
  if (existing) return { participant, subscription: existing, created: false };
  const id = randomUUID();
  const now = input.now ?? new Date().toISOString();
  let created = false;
  try {
    await db.transaction(async (transaction) => {
      await transaction.execute(
        `INSERT INTO homes_search_subscriptions (
          id, tenant_id, participant_id, conversation_identity, source_route_id, source_event_id, status, version, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, 'draft', 1, $7, $8)`,
        [id, input.tenantId, participant.id, input.conversationIdentity, input.sourceRouteId, input.sourceEventId, now, now],
      );
      await recordSearchEvent(transaction, { ...input, participantId: participant.id, subscriptionId: id, eventType: "search_draft_created", toStatus: "draft", version: 1, metadata: {}, now });
      created = true;
    });
  } catch (error) {
    if (!/unique|duplicate|23505/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
  const subscription = await findHomesSearchDraft(db, { tenantId: input.tenantId, participantId: participant.id, conversationIdentity: input.conversationIdentity });
  if (!subscription) throw new Error("Homes search draft creation did not converge.");
  return { participant, subscription, created };
}

export async function findHomesSearchDraft(db: AppDatabase, input: { tenantId: string; participantId: string; conversationIdentity: string }): Promise<HomesSearchSubscription | undefined> {
  const row = await db.queryOne<SearchRow>(
    `SELECT * FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2 AND conversation_identity = $3 AND status = 'draft'
     ORDER BY updated_at DESC, id DESC LIMIT 1`,
    [input.tenantId, input.participantId, input.conversationIdentity],
  );
  return row ? mapSearch(row) : undefined;
}

export async function listHomesSearches(db: AppDatabase, input: { tenantId: string; participantId: string; includeDeleted?: boolean }): Promise<HomesSearchSubscription[]> {
  const rows = await db.query<SearchRow>(
    `SELECT * FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2 ${input.includeDeleted ? "" : "AND status <> 'deleted'"}
     ORDER BY updated_at DESC, id DESC`,
    [input.tenantId, input.participantId],
  );
  return rows.map(mapSearch);
}

export async function getHomesSearchOwned(db: AppDatabase, scope: HomesSearchScope): Promise<HomesSearchSubscription> {
  const row = await db.queryOne<SearchRow>(
    `SELECT * FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2 AND participant_id = $3 AND conversation_identity = $4`,
    [scope.subscriptionId, scope.tenantId, scope.participantId, scope.conversationIdentity],
  );
  if (!row) throw new Error("Homes search is not available in this participant, tenant, and conversation scope.");
  return mapSearch(row);
}

export async function updateHomesSearch(
  db: AppDatabase,
  input: HomesSearchScope & {
    expectedVersion: number; sourceEventId: string; traceId: string; allowIncompleteCosts?: boolean; hardRequirements?: string; preferences?: string; apartmentType?: string; areaLabel?: string;
    maxRentMinorUnits?: number; maxRentPeriod?: "monthly" | "annual"; maxUpfrontMinorUnits?: number; unresolvedBudgetMinorUnits?: number | null; unconfirmedBudgetPeriod?: HomesPendingBudget["unconfirmedPeriod"]; feeTreatment?: HomesSearchSubscription["feeTreatment"]; moveInStart?: string; moveInEnd?: string | null;
    maxDistanceKm?: number; desiredTravelMinutes?: number; travelMode?: HomesSearchSubscription["travelMode"];
    /** Matching ignores the named area while a pin is saved, so a search moved to a new area drops its old pin and the distance and travel limits measured from it. */
    clearReferenceLocation?: boolean;
    mobilityPreferenceConfirmed?: boolean;
    notificationPreference?: HomesSearchSubscription["notificationPreference"]; notificationConsent?: boolean; expiresAt?: string; now?: string;
  },
): Promise<HomesSearchSubscription> {
  if ((input.hardRequirements?.length??0)>1000 || (input.preferences?.length??0)>1000) throw new Error("Keep requirements and preferences under 1,000 characters.");
  if (input.maxRentMinorUnits !== undefined && (!Number.isSafeInteger(input.maxRentMinorUnits) || input.maxRentMinorUnits <= 0)) throw new Error("Homes maximum rent must be positive minor units.");
  if (input.maxRentMinorUnits !== undefined && !input.maxRentPeriod) throw new Error("Homes maximum rent requires monthly or annual period.");
  if (input.maxUpfrontMinorUnits !== undefined && (!Number.isSafeInteger(input.maxUpfrontMinorUnits) || input.maxUpfrontMinorUnits <= 0)) throw new Error("Homes Maximum Total package must be positive minor units.");
  if (typeof input.unresolvedBudgetMinorUnits === "number" && (!Number.isSafeInteger(input.unresolvedBudgetMinorUnits) || input.unresolvedBudgetMinorUnits <= 0)) throw new Error("Homes unresolved budget must be positive minor units.");
  if (input.maxDistanceKm !== undefined && (!Number.isFinite(input.maxDistanceKm) || input.maxDistanceKm <= 0 || input.maxDistanceKm > 500)) throw new Error("Homes maximum distance must be between 0 and 500 km.");
  if (input.desiredTravelMinutes !== undefined && (!Number.isInteger(input.desiredTravelMinutes) || input.desiredTravelMinutes <= 0 || input.desiredTravelMinutes > 600 || !input.travelMode)) throw new Error("Homes travel preference requires bounded minutes and a mode.");
  if (input.moveInStart) validDate(input.moveInStart); if (input.moveInEnd) validDate(input.moveInEnd);
  if (input.expiresAt) validTimestamp(input.expiresAt);
  if (input.notificationConsent === true && !input.notificationPreference) throw new Error("Homes notification consent requires a notification preference.");
  if (input.allowIncompleteCosts !== undefined && typeof input.allowIncompleteCosts !== "boolean") throw new Error("Choose whether to allow incomplete costs.");
  const now = input.now ?? new Date().toISOString();
  return await mutateSearch(db, input, "search_criteria_updated", async (transaction, current) => {
    await transaction.execute(
      `UPDATE homes_search_subscriptions SET
        allow_incomplete_costs = CASE WHEN $39 THEN $40 ELSE allow_incomplete_costs END,
        hard_requirements = CASE WHEN $35 THEN $36 ELSE hard_requirements END,
        preferences = CASE WHEN $37 THEN $38 ELSE preferences END,
        apartment_type = CASE WHEN $1 THEN $2 ELSE apartment_type END,
        area_label = CASE WHEN $3 THEN $4 ELSE area_label END,
        max_rent_minor_units = CASE WHEN $8 AND $9 = 'rent_plus_disclosed_fees' AND $31 AND NOT $5 THEN NULL WHEN $5 THEN $6 ELSE max_rent_minor_units END,
        currency = CASE WHEN $5 OR $31 OR $34::bigint IS NOT NULL THEN 'NGN' WHEN $33 AND max_rent_minor_units IS NULL AND max_upfront_minor_units IS NULL THEN NULL ELSE currency END,
        max_rent_period = CASE WHEN $8 AND $9 = 'rent_plus_disclosed_fees' AND $31 AND NOT $5 THEN NULL WHEN $5 THEN $7 ELSE max_rent_period END,
        max_upfront_minor_units = CASE WHEN $8 AND $9 = 'rent_only' THEN NULL WHEN $31 THEN $32 ELSE max_upfront_minor_units END,
        unresolved_budget_minor_units = CASE WHEN $33 THEN $34 WHEN $5 OR $31 THEN NULL ELSE unresolved_budget_minor_units END,
        fee_treatment = CASE WHEN $8 THEN $9 ELSE fee_treatment END,
        move_in_start = CASE WHEN $10 THEN $11 ELSE move_in_start END,
        move_in_end = CASE WHEN $12 THEN $13 ELSE move_in_end END,
        max_distance_km = CASE WHEN $14 THEN $15 WHEN $41 THEN NULL ELSE max_distance_km END,
        desired_travel_minutes = CASE WHEN $16 THEN $17 WHEN $41 THEN NULL ELSE desired_travel_minutes END,
        travel_mode = CASE WHEN $16 THEN $18 WHEN $41 THEN NULL ELSE travel_mode END,
        mobility_preference_confirmed = CASE WHEN $19 THEN $20 ELSE mobility_preference_confirmed END,
        notification_preference = CASE WHEN $21 THEN $22 ELSE notification_preference END,
        notification_consent = CASE WHEN $23 THEN $24 ELSE notification_consent END,
        notification_consent_at = CASE WHEN $23 THEN CASE WHEN $24 THEN $25 ELSE NULL END ELSE notification_consent_at END,
        notification_consent_event_id = CASE WHEN $23 THEN CASE WHEN $24 THEN $26 ELSE NULL END ELSE notification_consent_event_id END,
        expires_at = CASE WHEN $27 THEN $28 ELSE expires_at END,
        reference_latitude = CASE WHEN $41 THEN NULL ELSE reference_latitude END, reference_longitude = CASE WHEN $41 THEN NULL ELSE reference_longitude END,
        reference_location_source = CASE WHEN $41 THEN NULL ELSE reference_location_source END, reference_location_event_id = CASE WHEN $41 THEN NULL ELSE reference_location_event_id END,
        review_digest = NULL, version = version + 1, updated_at = $29 WHERE id = $30`,
      [input.apartmentType !== undefined, input.apartmentType ?? null, input.areaLabel !== undefined, input.areaLabel ?? null,
        input.maxRentMinorUnits !== undefined, input.maxRentMinorUnits ?? null, input.maxRentPeriod ?? null, input.feeTreatment !== undefined, input.feeTreatment ?? null,
        input.moveInStart !== undefined, input.moveInStart ?? null, input.moveInEnd !== undefined, input.moveInEnd ?? null,
        input.maxDistanceKm !== undefined, input.maxDistanceKm ?? null, input.desiredTravelMinutes !== undefined, input.desiredTravelMinutes ?? null,
        input.travelMode ?? null, input.mobilityPreferenceConfirmed !== undefined, input.mobilityPreferenceConfirmed ?? false,
        input.notificationPreference !== undefined, input.notificationPreference ?? null,
        input.notificationConsent !== undefined, input.notificationConsent ?? false, now, input.sourceEventId,
        input.expiresAt !== undefined, input.expiresAt ?? null, now, current.id,
        input.maxUpfrontMinorUnits !== undefined, input.maxUpfrontMinorUnits ?? null,
        input.unresolvedBudgetMinorUnits !== undefined, input.unresolvedBudgetMinorUnits ?? null,
        input.hardRequirements !== undefined, input.hardRequirements ?? null,input.preferences !== undefined,input.preferences ?? null,input.allowIncompleteCosts !== undefined,input.allowIncompleteCosts ?? false, input.clearReferenceLocation === true],
    );
    return { fieldsUpdated: true, exactReferenceLocationChanged: input.clearReferenceLocation === true && current.referenceLatitude !== undefined, ...(input.unresolvedBudgetMinorUnits ? { unconfirmedBudgetPeriod: input.unconfirmedBudgetPeriod ?? null } : {}) };
  });
}

/** An amount Neo has asked about but not accepted. `unconfirmedPeriod` is set while Neo waits for a yes. */
export type HomesPendingBudget = { minorUnits: number; unconfirmedPeriod?: "monthly" | "annual" | "unknown" };

export async function homesPendingBudget(db: AppDatabase, search: HomesSearchSubscription): Promise<HomesPendingBudget | undefined> {
  if (!search.unresolvedBudgetMinorUnits) return undefined;
  const asked = await db.queryOne<{ period: HomesPendingBudget["unconfirmedPeriod"] | null }>(
    `SELECT metadata_json::jsonb ->> 'unconfirmedBudgetPeriod' AS period FROM homes_search_events
     WHERE tenant_id = $1 AND subscription_id = $2 AND event_type = 'search_criteria_updated' AND metadata_json LIKE '%"unconfirmedBudgetPeriod"%'
     ORDER BY subscription_version DESC LIMIT 1`, [search.tenantId, search.id]);
  return { minorUnits: search.unresolvedBudgetMinorUnits, ...(asked?.period ? { unconfirmedPeriod: asked.period } : {}) };
}

export async function setHomesSearchReferenceLocation(
  db: AppDatabase,
  input: HomesSearchScope & { expectedVersion: number; latitude: number; longitude: number; source: "whatsapp_shared_location" | "whatsapp_pinned_location"; sourceEventId: string; traceId: string; now?: string },
): Promise<HomesSearchSubscription> {
  if (!Number.isFinite(input.latitude) || input.latitude < -90 || input.latitude > 90 || !Number.isFinite(input.longitude) || input.longitude < -180 || input.longitude > 180) throw new Error("Homes reference location is invalid.");
  return await mutateSearch(db, input, "search_reference_location_recorded", async (transaction, current, now) => {
    await transaction.execute(
      `UPDATE homes_search_subscriptions SET reference_latitude = $1, reference_longitude = $2, reference_location_source = $3,
       reference_location_event_id = $4, review_digest = NULL, version = version + 1, updated_at = $5 WHERE id = $6`,
      [input.latitude, input.longitude, input.source, input.sourceEventId, now, current.id],
    );
    return { exactReferenceLocationChanged: true, source: input.source };
  });
}

export async function homesSearchMissingFields(db: AppDatabase, scope: HomesSearchScope): Promise<string[]> {
  const search = await getHomesSearchOwned(db, scope);
  const missing: string[] = [];
  if (!search.apartmentType) missing.push("apartment type");
  if (!search.areaLabel && (search.referenceLatitude === undefined || search.referenceLongitude === undefined)) missing.push("desired area or reference location");
  if (search.unresolvedBudgetMinorUnits || (!search.maxUpfrontMinorUnits && (!search.maxRentMinorUnits || !search.maxRentPeriod))) missing.push("maximum rent");
  if (!search.moveInStart && !search.flexibleMoveIn) missing.push("move-in date");
  if (!search.notificationConsent) missing.push("notification consent");
  return missing;
}

export async function stageHomesSearchAction(
  db: AppDatabase,
  input: HomesSearchScope & { action: HomesSearchAction; expectedVersion: number; sourceEventId: string; traceId: string; expiresAt: string; now?: string },
): Promise<{ subscription: HomesSearchSubscription; summary: string; token: string }> {
  validTimestamp(input.expiresAt);
  const now = input.now ?? new Date().toISOString();
  const current = await getHomesSearchOwned(db, input);
  if (current.version !== input.expectedVersion) throw new Error("Homes search changed before review.");
  const targetStatus = actionTarget(input.action);
  assertActionState(input.action, current.status);
  if (input.action === "activate_search" && (await homesSearchMissingFields(db, input)).length > 0) throw new Error("Homes search is incomplete and cannot be activated.");
  const reviewDigest = searchDigest(current, targetStatus);
  const existing = await findOpenDomainConfirmation(db, SEARCH_ACTIONS, {
    tenantId: input.tenantId, actorId: input.actorId, subjectId: current.id, sessionId: input.conversationIdentity, actionType: input.action,
  });
  if (existing && existing.confirmation.expiresAt > now && existing.confirmation.payload.subscriptionVersion === current.version && existing.confirmation.payload.reviewDigest === reviewDigest) {
    return { subscription: current, summary: existing.confirmation.displayedSummary, token: existing.token };
  }
  const summary = searchReviewSummary(current, input.action);
  return await db.transaction(async (transaction) => {
    const locked = await lockSearch(transaction, input);
    if (locked.version !== input.expectedVersion || locked.status !== current.status) throw new Error("Homes search changed before review.");
    await transaction.execute("UPDATE homes_search_subscriptions SET review_digest = $1, updated_at = $2 WHERE id = $3", [reviewDigest, now, current.id]);
    const confirmation = await createDomainConfirmation(transaction, SEARCH_ACTIONS, {
      tenantId: input.tenantId, actionType: input.action, actorId: input.actorId, subjectType: "homes_search", subjectId: current.id,
      sessionId: input.conversationIdentity, payload: { subscriptionId: current.id, participantId: input.participantId, subscriptionVersion: current.version, reviewDigest, targetStatus },
      displayedSummary: summary, expiresAt: input.expiresAt, idempotencyKey: `homes-search:${current.id}:${input.action}:v${current.version}:${reviewDigest}:${input.sourceEventId}`, now, supersedeScope: "subject_action",
    });
    await recordSearchEvent(transaction, { ...input, eventType: "search_action_reviewed", fromStatus: current.status, toStatus: current.status, version: current.version, metadata: { action: input.action }, now });
    return { subscription: await getHomesSearchOwned(transaction, input), summary, token: confirmation.token };
  });
}

export async function confirmHomesSearchAction(
  db: AppDatabase,
  input: HomesSearchScope & { action: HomesSearchAction; token: string; confirmationEventId: string; traceId: string; now?: string; urgencyAccessEnabled?: boolean },
): Promise<HomesSearchSubscription> {
  return await db.transaction(async (transaction) => {
    const now = input.now ?? new Date().toISOString();
    const participant = await transaction.queryOne<{id:string}>("SELECT id FROM homes_participants WHERE tenant_id=$1 AND id=$2 AND canonical_phone NOT LIKE 'deleted:%' FOR UPDATE",[input.tenantId,input.participantId]);
    if (!participant) throw new Error("Homes participant is unavailable in this tenant.");
    const confirmation = await claimDomainConfirmation(transaction, SEARCH_ACTIONS, {
      tenantId: input.tenantId, token: input.token, actorId: input.actorId, subjectId: input.subscriptionId,
      sessionId: input.conversationIdentity, confirmationEventId: input.confirmationEventId, now,
    });
    if (confirmation.actionType !== input.action) throw new Error("Homes search action does not match the reviewed action.");
    const current = await lockSearch(transaction, input);
    assertActionState(input.action, current.status);
    const targetStatus = actionTarget(input.action);
    if (current.version !== confirmation.payload.subscriptionVersion || current.reviewDigest !== confirmation.payload.reviewDigest
      || current.participantId !== confirmation.payload.participantId || targetStatus !== confirmation.payload.targetStatus) {
      throw new Error("Homes search changed after review. Nothing was changed.");
    }
    if (input.action === "activate_search" && (await homesSearchMissingFields(transaction, input)).length > 0) throw new Error("Homes search is no longer complete.");
    if (input.urgencyAccessEnabled && targetStatus === "active") {
      const capacity = await homesAccessSearchCapacity(transaction, { tenantId: input.tenantId, participantId: input.participantId, now });
      if (capacity.active >= capacity.allowed) throw new Error("Your active search limit is reached. Pause a search before starting another.");
    }
    const nextVersion = current.version + 1;
    if (targetStatus === "deleted") {
      await transaction.execute(
        `UPDATE homes_search_subscriptions SET status = 'deleted', hard_requirements=NULL,preferences=NULL, apartment_type = NULL, area_label = NULL,
         reference_latitude = NULL, reference_longitude = NULL, reference_location_source = NULL, reference_location_event_id = NULL,
         max_rent_minor_units = NULL, currency = NULL, max_rent_period = NULL, max_upfront_minor_units = NULL, unresolved_budget_minor_units = NULL, fee_treatment = NULL, move_in_start = NULL, move_in_end = NULL,
         max_distance_km = NULL, desired_travel_minutes = NULL, travel_mode = NULL, notification_preference = NULL,
         mobility_preference_confirmed = FALSE,
         notification_consent = FALSE, notification_consent_at = NULL, notification_consent_event_id = NULL,
         review_digest = NULL, deleted_at = $1, version = $2, updated_at = $3 WHERE id = $4`,
        [now, nextVersion, now, current.id],
      );
    } else {
      await transaction.execute(
        `UPDATE homes_search_subscriptions SET status = $1, review_digest = NULL, version = $2,
         activated_at = CASE WHEN $1 = 'active' THEN COALESCE(activated_at, $3) ELSE activated_at END,
         paused_at = CASE WHEN $1 = 'paused' THEN $3 ELSE NULL END, updated_at = $4 WHERE id = $5`,
        [targetStatus, nextVersion, now, now, current.id],
      );
    }
    await suppressSearchDiscovery(transaction, input.tenantId, current.id, now);
    if (targetStatus === "deleted") {
      const taskContexts=await transaction.query<{id:string;context_json:string}>("SELECT id,context_json FROM homes_operations_tasks WHERE tenant_id=$1 AND participant_id=$2",[input.tenantId,input.participantId]);
      for(const task of taskContexts){const context=JSON.parse(task.context_json) as {searches?:{id:string}[]};if(context.searches?.some(item=>item.id===current.id)){context.searches=context.searches.filter(item=>item.id!==current.id);await transaction.execute("UPDATE homes_operations_tasks SET context_json=$1 WHERE id=$2",[JSON.stringify(context),task.id]);}}
      await transaction.execute("DELETE FROM homes_renter_context WHERE tenant_id=$1 AND participant_id=$2 AND selected_match_id IN (SELECT id FROM homes_matches WHERE subscription_id=$3)",[input.tenantId,input.participantId,current.id]);
      await transaction.execute("DELETE FROM homes_media_dispatches WHERE tenant_id=$1 AND participant_id=$2 AND match_id IN (SELECT id FROM homes_matches WHERE subscription_id=$3)",[input.tenantId,input.participantId,current.id]);
      await transaction.execute("DELETE FROM homes_shortlist WHERE tenant_id=$1 AND match_id IN (SELECT id FROM homes_matches WHERE subscription_id=$2)", [input.tenantId,current.id]);
      await transaction.execute("UPDATE homes_operations_tasks SET status='cancelled',context_json='{}',question='',reply='',version=version+1 WHERE tenant_id=$1 AND match_id IN (SELECT id FROM homes_matches WHERE subscription_id=$2)",[input.tenantId,current.id]);
      await transaction.execute("UPDATE homes_self_visits SET status='cancelled',slot_at=NULL,preferred_slots='',meeting_details='',meeting_authorized=FALSE,charges_text='Unknown',access_evidence='',outcome='',version=version+1 WHERE tenant_id=$1 AND match_id IN (SELECT id FROM homes_matches WHERE subscription_id=$2)",[input.tenantId,current.id]);
      await clearHomesJourneyConfirmations(transaction,input.tenantId,input.participantId,current.id);
      await transaction.execute("UPDATE homes_visit_reminders SET status='cancelled' WHERE tenant_id=$1 AND visit_id IN (SELECT id FROM homes_self_visits WHERE match_id IN (SELECT id FROM homes_matches WHERE subscription_id=$2))",[input.tenantId,current.id]);
    }
    await recordSearchEvent(transaction, { ...input, sourceEventId: input.confirmationEventId, eventType: `search_${targetStatus}`, fromStatus: current.status, toStatus: targetStatus, version: nextVersion, metadata: { confirmed: true }, now });
    await completeDomainConfirmation(transaction, SEARCH_ACTIONS, { tenantId: input.tenantId, id: confirmation.id, result: { subscriptionId: current.id, status: targetStatus, version: nextVersion }, now });
    return await getHomesSearchOwned(transaction, input);
  });
}

export async function expireHomesSearch(db: AppDatabase, input: HomesSearchScope & { sourceEventId: string; traceId: string; now?: string }): Promise<HomesSearchSubscription> {
  return await db.transaction(async (transaction) => {
    const current = await lockSearch(transaction, input);
    if (["expired", "deleted"].includes(current.status)) return current;
    const now = input.now ?? new Date().toISOString();
    await transaction.execute("UPDATE homes_search_subscriptions SET status = 'expired', notification_consent = FALSE, notification_consent_at = NULL, notification_consent_event_id = NULL, review_digest = NULL, expires_at = $1, version = version + 1, updated_at = $2 WHERE id = $3", [now, now, current.id]);
    const updated = await getHomesSearchOwned(transaction, input);
    await recordSearchEvent(transaction, { ...input, eventType: "search_expired", fromStatus: current.status, toStatus: "expired", version: updated.version, metadata: {}, now });
    return updated;
  });
}

export function searchReviewSummary(search: HomesSearchSubscription, action: HomesSearchAction): string {
  const actionLabel = action.replace("_search", "").replace("_", " ");
  const { packageMaximum: packageLimit, rentMaximum } = rentalBudgetLimits(search);
  return [
    `Review search v${search.version} — ${actionLabel}`,
    `Must-haves: ${search.hardRequirements??"none stated"}${search.hardRequirements?"; details unconfirmed, staff review required":""}`,
    `Preferences: ${search.preferences??"none stated"}; optional, not hard exclusions`,
    `Type: ${search.apartmentType ?? "not set"}`,
    `Area: ${search.areaLabel ?? (search.referenceLatitude !== undefined ? "private reference location" : "not set")}`,
    ...(rentMaximum !== undefined ? [`Maximum rent: ${formatNaira(rentMaximum)} ${search.maxRentPeriod}`] : []),
    ...(packageLimit ? [`Maximum Total package: ${formatNaira(packageLimit)}`] : []),
    `Fees: ${search.maxUpfrontMinorUnits ? "rent and included charges must fit Maximum Total package; separately paid charges are excluded" : search.feeTreatment === "rent_plus_disclosed_fees" ? "rent and included charges must fit the Total package limit" : "disclosed separately; Total package limit not specified"}`,
    `Move-in: ${search.moveInStart ?? (search.flexibleMoveIn ? "flexible" : "not set")}${search.moveInEnd ? ` to ${search.moveInEnd}` : ""}`,
    `Notifications: ${search.notificationPreference ?? "standard"}; consent ${search.notificationConsent ? "given" : "not given"}`,
    ...(search.maxDistanceKm ? [`Maximum distance: ${search.maxDistanceKm} km straight-line boundary`] : []),
    ...(search.desiredTravelMinutes ? [`Travel preference: ${search.desiredTravelMinutes} minutes ${search.travelMode}; used only with supported provider evidence`] : []),
  ].join("\n");
}

async function mutateSearch(
  db: AppDatabase,
  input: HomesSearchScope & { expectedVersion: number; sourceEventId: string; traceId: string; now?: string },
  eventType: string,
  mutate: (transaction: AppDatabase, current: HomesSearchSubscription, now: string) => Promise<Record<string, unknown>>,
): Promise<HomesSearchSubscription> {
  return await db.transaction(async (transaction) => {
    const duplicate = await transaction.queryOne<{ id: string }>("SELECT id FROM homes_search_events WHERE tenant_id = $1 AND subscription_id = $2 AND source_event_id = $3 AND event_type = $4", [input.tenantId, input.subscriptionId, input.sourceEventId, eventType]);
    if (duplicate) return await getHomesSearchOwned(transaction, input);
    const current = await lockSearch(transaction, input);
    if (!["draft","active","paused"].includes(current.status)) throw new Error("Only a current Homes search can be edited.");
    if (current.version !== input.expectedVersion) throw new Error("Homes search changed. Review the current version.");
    const now = input.now ?? new Date().toISOString();
    const metadata = await mutate(transaction, current, now);
    if (current.status==='active') await transaction.execute("UPDATE homes_search_subscriptions SET status='paused',paused_at=$1 WHERE id=$2",[now,current.id]);
    const updated = await getHomesSearchOwned(transaction, input);
    await transaction.execute("UPDATE platform_pending_confirmations SET status = 'invalidated', updated_at = $1 WHERE tenant_id = $2 AND domain = 'homes' AND subject_id = $3 AND status = 'awaiting_confirmation'", [now, input.tenantId, current.id]);
    await suppressSearchDiscovery(transaction, input.tenantId, current.id, now);
    await recordSearchEvent(transaction, { ...input, eventType, fromStatus: current.status, toStatus: updated.status, version: updated.version, metadata, now });
    return updated;
  });
}

async function lockSearch(db: AppDatabase, scope: HomesSearchScope): Promise<HomesSearchSubscription> {
  const row = await db.queryOne<SearchRow>("SELECT * FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2 AND participant_id = $3 AND conversation_identity = $4 FOR UPDATE", [scope.subscriptionId, scope.tenantId, scope.participantId, scope.conversationIdentity]);
  if (!row) throw new Error("Homes search mutation is outside the exact participant, tenant, or conversation scope.");
  return mapSearch(row);
}

async function recordSearchEvent(db: AppDatabase, input: {
  tenantId: string; participantId: string; subscriptionId: string; actorId: string; eventType: string; fromStatus?: HomesSearchStatus; toStatus?: HomesSearchStatus;
  version: number; sourceEventId: string; traceId: string; metadata: Record<string, unknown>; now: string;
}): Promise<void> {
  await db.execute(
    `INSERT INTO homes_search_events (id, tenant_id, subscription_id, participant_id, actor_id, event_type, from_status, to_status, subscription_version, source_event_id, trace_id, metadata_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (tenant_id, subscription_id, source_event_id, event_type) DO NOTHING`,
    [randomUUID(), input.tenantId, input.subscriptionId, input.participantId, input.actorId, input.eventType, input.fromStatus ?? null, input.toStatus ?? null,
      input.version, input.sourceEventId, input.traceId, JSON.stringify(input.metadata), input.now],
  );
}

function actionTarget(action: HomesSearchAction): "active" | "paused" | "deleted" | "completed" {
  return action === "pause_search" ? "paused" : action === "delete_search" ? "deleted" : action === "complete_search" ? "completed" : "active";
}
function assertActionState(action: HomesSearchAction, status: HomesSearchStatus): void {
  const allowed = action === "activate_search" ? status === "draft" : action === "pause_search" ? status === "active" : action === "resume_search" ? status === "paused" : action === "complete_search" ? ["active","paused"].includes(status) : status !== "deleted";
  if (!allowed) throw new Error(`Homes ${action} is not allowed from ${status}.`);
}
function searchDigest(search: HomesSearchSubscription, targetStatus: string): string {
  return createHash("sha256").update(JSON.stringify({ ...search, referenceLatitude: search.referenceLatitude, referenceLongitude: search.referenceLongitude, targetStatus, reviewDigest: undefined, updatedAt: undefined })).digest("hex");
}
function mapSearch(row: SearchRow): HomesSearchSubscription {
  return {
    ...(row.flexible_move_in ? { flexibleMoveIn: true } : {}),
    allowIncompleteCosts: Boolean(row.allow_incomplete_costs),
    id: row.id, tenantId: row.tenant_id, participantId: row.participant_id, conversationIdentity: row.conversation_identity,
    sourceRouteId: row.source_route_id, sourceEventId: row.source_event_id, status: row.status,
    ...(row.hard_requirements?{hardRequirements:row.hard_requirements}:{}),...(row.preferences?{preferences:row.preferences}:{}),
    ...(row.apartment_type ? { apartmentType: row.apartment_type } : {}), ...(row.area_label ? { areaLabel: row.area_label } : {}),
    ...(row.reference_latitude !== null ? { referenceLatitude: Number(row.reference_latitude) } : {}), ...(row.reference_longitude !== null ? { referenceLongitude: Number(row.reference_longitude) } : {}),
    ...(row.reference_location_source ? { referenceLocationSource: row.reference_location_source } : {}), ...(row.reference_location_event_id ? { referenceLocationEventId: row.reference_location_event_id } : {}),
    ...(row.max_rent_minor_units !== null ? { maxRentMinorUnits: Number(row.max_rent_minor_units) } : {}), ...(row.currency ? { currency: row.currency } : {}), ...(row.max_rent_period ? { maxRentPeriod: row.max_rent_period } : {}),
    ...(row.unresolved_budget_minor_units !== null ? { unresolvedBudgetMinorUnits: Number(row.unresolved_budget_minor_units) } : {}),
    ...(row.max_upfront_minor_units !== null ? { maxUpfrontMinorUnits: Number(row.max_upfront_minor_units) } : {}),
    ...(row.fee_treatment ? { feeTreatment: row.fee_treatment } : {}), ...(row.move_in_start ? { moveInStart: row.move_in_start } : {}), ...(row.move_in_end ? { moveInEnd: row.move_in_end } : {}),
    ...(row.max_distance_km !== null ? { maxDistanceKm: Number(row.max_distance_km) } : {}), ...(row.desired_travel_minutes !== null ? { desiredTravelMinutes: row.desired_travel_minutes } : {}),
    ...(row.travel_mode ? { travelMode: row.travel_mode } : {}), mobilityPreferenceConfirmed: row.mobility_preference_confirmed,
    ...(row.notification_preference ? { notificationPreference: row.notification_preference } : {}),
    notificationConsent: row.notification_consent, ...(row.notification_consent_at ? { notificationConsentAt: row.notification_consent_at } : {}),
    ...(row.notification_consent_event_id ? { notificationConsentEventId: row.notification_consent_event_id } : {}), version: row.version,
    ...(row.review_digest ? { reviewDigest: row.review_digest } : {}), ...(row.activated_at ? { activatedAt: row.activated_at } : {}),
    ...(row.paused_at ? { pausedAt: row.paused_at } : {}), ...(row.expires_at ? { expiresAt: row.expires_at } : {}), ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}
function validDate(value: string): void { if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw new Error("Homes date must use YYYY-MM-DD."); }
function validTimestamp(value: string): void { if (!value || Number.isNaN(Date.parse(value))) throw new Error("Homes timestamp is invalid."); }

async function suppressSearchDiscovery(db: AppDatabase, tenantId: string, subscriptionId: string, now: string): Promise<void> {
 await db.execute("UPDATE homes_visit_reminders SET status='cancelled',updated_at=$1 WHERE tenant_id=$2 AND status='waiting' AND visit_id IN (SELECT v.id FROM homes_self_visits v JOIN homes_matches m ON m.id=v.match_id WHERE m.subscription_id=$3)",[now,tenantId,subscriptionId]);
 await db.execute("UPDATE homes_match_alerts SET status='suppressed',updated_at=$1 WHERE tenant_id=$2 AND status IN ('pending','reconciling') AND match_id IN (SELECT id FROM homes_matches WHERE subscription_id=$3)",[now,tenantId,subscriptionId]);
 await db.execute("UPDATE homes_matches SET status='stale',updated_at=$1 WHERE tenant_id=$2 AND subscription_id=$3 AND status NOT IN ('stale','expired')",[now,tenantId,subscriptionId]);
}
