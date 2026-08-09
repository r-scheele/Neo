import { createHash, randomUUID } from "node:crypto";

import { insertAuditLogAsync } from "../../audit";
import type { AppDatabase } from "../../db";

export async function deleteHomesParticipantData(db: AppDatabase, input: {
  tenantId: string;
  participantId: string;
  actorId: string;
  sourceEventId: string;
  traceId: string;
  now?: string;
}): Promise<{ searchesDeleted: number; listingsWithdrawn: number; alertsSuppressed: number }> {
  const now = input.now ?? new Date().toISOString();
  return await db.transaction(async (transaction) => {
    const participant = await transaction.queryOne<{ id: string; canonical_phone: string }>(
      "SELECT id, canonical_phone FROM homes_participants WHERE tenant_id = $1 AND id = $2 FOR UPDATE",
      [input.tenantId, input.participantId],
    );
    if (!participant) throw new Error("Homes participant was not found in this tenant.");
    const searches = await transaction.query<{ id: string; version: number; status: string }>(
      "SELECT id, version, status FROM homes_search_subscriptions WHERE tenant_id = $1 AND participant_id = $2 AND status <> 'deleted' FOR UPDATE",
      [input.tenantId, input.participantId],
    );
    for (const search of searches) {
      await transaction.execute(`UPDATE homes_search_subscriptions SET status = 'deleted', apartment_type = NULL, area_label = NULL,
        reference_latitude = NULL, reference_longitude = NULL, reference_location_source = NULL, reference_location_event_id = NULL,
        max_rent_minor_units = NULL, currency = NULL, max_rent_period = NULL, fee_treatment = NULL, move_in_start = NULL,
        move_in_end = NULL, max_distance_km = NULL, desired_travel_minutes = NULL, travel_mode = NULL,
        mobility_preference_confirmed = FALSE, notification_preference = NULL, notification_consent = FALSE,
        notification_consent_at = NULL, notification_consent_event_id = NULL, review_digest = NULL, deleted_at = $1,
        version = version + 1, updated_at = $2 WHERE id = $3`, [now, now, search.id]);
      await transaction.execute(`INSERT INTO homes_search_events (id, tenant_id, subscription_id, participant_id, actor_id, event_type,
        from_status, to_status, subscription_version, source_event_id, trace_id, metadata_json, created_at)
        VALUES ($1,$2,$3,$4,$5,'privacy_search_deleted',$6,'deleted',$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`, [
        randomUUID(), input.tenantId, search.id, input.participantId, input.actorId, search.status, search.version + 1,
        input.sourceEventId, input.traceId, JSON.stringify({ personalCriteriaCleared: true }), now,
      ]);
    }
    const listings = await transaction.execute(`UPDATE homes_listings SET status = 'withdrawn', latitude = NULL, longitude = NULL,
      location_source = NULL, location_provenance_event_id = NULL, review_digest = NULL, withdrawn_at = $1,
      version = version + 1, updated_at = $2 WHERE tenant_id = $3 AND owner_participant_id = $4 AND status IN ('draft','review','published')`,
    [now, now, input.tenantId, input.participantId]);
    await transaction.execute("UPDATE homes_listing_media SET status = 'removed', removed_at = $1 WHERE tenant_id = $2 AND owner_participant_id = $3 AND status <> 'removed'", [now, input.tenantId, input.participantId]);
    const alerts = await transaction.execute(`UPDATE homes_match_alerts SET status = 'suppressed', updated_at = $1
      WHERE tenant_id = $2 AND status IN ('pending','reconciling') AND (recipient_participant_id = $3 OR match_id IN (
        SELECT id FROM homes_matches WHERE tenant_id = $2 AND (seeker_participant_id = $3 OR lister_participant_id = $3)
      ))`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_matches SET status = 'stale', updated_at = $1 WHERE tenant_id = $2
      AND (seeker_participant_id = $3 OR lister_participant_id = $3) AND status NOT IN ('introduced','stale','expired')`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_interests SET status = 'expired', updated_at = $1 WHERE tenant_id = $2
      AND seeker_participant_id = $3 AND status IN ('review','expressed')`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_introduction_consents SET status = 'expired', updated_at = $1 WHERE tenant_id = $2
      AND participant_id = $3 AND status IN ('pending','consented')`, [now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_access_grants SET status = 'revoked', revoked_at = $1, version = version + 1, updated_at = $2
      WHERE tenant_id = $3 AND participant_id = $4 AND status IN ('pending_review','active')`, [now, now, input.tenantId, input.participantId]);
    await transaction.execute(`UPDATE homes_access_payment_evidence SET evidence_json = '{}', amount_minor_units = NULL, currency = NULL,
      updated_at = $1 WHERE tenant_id = $2 AND participant_id = $3`, [now, input.tenantId, input.participantId]);
    await transaction.execute("UPDATE homes_listing_reports SET details = NULL, updated_at = $1 WHERE tenant_id = $2 AND reporter_participant_id = $3", [now, input.tenantId, input.participantId]);
    await transaction.execute("UPDATE homes_participants SET canonical_phone = $1, updated_at = $2 WHERE id = $3", [
      `deleted:${createHash("sha256").update(`${input.tenantId}:${participant.canonical_phone}`).digest("hex")}`,
      now,
      participant.id,
    ]);
    await insertAuditLogAsync(transaction, {
      actor: { actorType: "system", actorId: input.actorId },
      action: "homes.privacy_deleted",
      entityType: "homes_participant",
      entityId: input.participantId,
      before: { status: "identifiable" },
      after: { status: "pseudonymized", searchesDeleted: searches.length, listingsWithdrawn: listings.changes, alertsSuppressed: alerts.changes },
    });
    return { searchesDeleted: searches.length, listingsWithdrawn: listings.changes, alertsSuppressed: alerts.changes };
  });
}
