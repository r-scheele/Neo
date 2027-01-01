import { randomUUID } from "node:crypto";

import type { AppDatabase } from "../../shared/db";
import { readHomesAllowedValues } from "./allowed-values";

export type HomesAlertConsent = {
  searchId: string;
  status: string;
  areaLabel?: string;
  apartmentType?: string;
  maxRentMinorUnits?: number;
  maxRentPeriod?: string;
  notificationConsent: boolean;
  notificationPreference?: string;
  notificationConsentAt?: string;
  version: number;
  updatedAt: string;
};

type AlertConsentRow = {
  id: string; tenant_id: string; participant_id: string; status: string; area_label: string | null; apartment_type: string | null;
  max_rent_minor_units: number | null; max_rent_period: string | null;
  notification_consent: boolean; notification_preference: string | null; notification_consent_at: string | null;
  version: number; updated_at: string;
};

/**
 * The alert preferences the database allows. The list is read from the
 * constraint that owns it, so the client never carries its own copy.
 */
export async function readHomesAlertPreferenceOptions(db: AppDatabase): Promise<string[]> {
  return await readHomesAllowedValues(db, { table: "homes_search_subscriptions", column: "notification_preference" });
}

/**
 * Lists the participant's searches with the alert consent state for each one.
 * Only the public area label is returned, never the private reference point.
 */
export async function listHomesSearchAlertConsents(
  db: AppDatabase,
  input: { tenantId: string; participantId: string },
): Promise<HomesAlertConsent[]> {
  const rows = await db.query<AlertConsentRow>(
    `SELECT id, tenant_id, participant_id, status, area_label, apartment_type, max_rent_minor_units, max_rent_period,
            notification_consent, notification_preference, notification_consent_at, version, updated_at
       FROM homes_search_subscriptions
      WHERE tenant_id = $1 AND participant_id = $2 AND status <> 'deleted'
      ORDER BY updated_at DESC, id DESC`,
    [input.tenantId, input.participantId],
  );
  return rows.map((row) => ({
    searchId: row.id,
    status: row.status,
    ...(row.area_label ? { areaLabel: row.area_label } : {}),
    ...(row.apartment_type ? { apartmentType: row.apartment_type } : {}),
    ...(row.max_rent_minor_units !== null ? { maxRentMinorUnits: Number(row.max_rent_minor_units) } : {}),
    ...(row.max_rent_period ? { maxRentPeriod: row.max_rent_period } : {}),
    notificationConsent: row.notification_consent,
    ...(row.notification_preference ? { notificationPreference: row.notification_preference } : {}),
    ...(row.notification_consent_at ? { notificationConsentAt: row.notification_consent_at } : {}),
    version: Number(row.version),
    updatedAt: row.updated_at,
  }));
}

/**
 * Records the consent a participant gave, or takes it back, for one search.
 *
 * Consent is separate from the search itself, so a participant can follow a
 * search without alerts, or take alerts back without deleting the search.
 * Withdrawing consent also suppresses the alerts that were already queued for
 * that search, the same way the canonical pause and delete rules do.
 *
 * Repeating a saved agreement changes nothing, so a retried request cannot count as agreeing again after a stop.
 */
export async function setHomesSearchAlertConsent(
  db: AppDatabase,
  input: {
    tenantId: string;
    participantId: string;
    searchId: string;
    consent: boolean;
    preference?: string;
    sourceEventId: string;
    traceId?: string;
    now?: string;
  },
): Promise<HomesAlertConsent> {
  const now = input.now ?? new Date().toISOString();
  if (!input.sourceEventId.trim()) throw new Error("Homes alert consent needs a source event.");
  return await db.transaction(async (transaction) => {
    const current = await transaction.queryOne<AlertConsentRow>(
      `SELECT id, tenant_id, participant_id, status, area_label, apartment_type, notification_consent,
              notification_preference, notification_consent_at, version, updated_at
         FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2 AND participant_id = $3 FOR UPDATE`,
      [input.searchId, input.tenantId, input.participantId],
    );
    if (!current) throw new Error("Homes search is not available for this participant.");
    if (!["draft", "active", "paused"].includes(current.status)) throw new Error("This Homes search can no longer receive alerts.");
    if (input.consent && await transaction.queryOne(
      `SELECT 1 FROM homes_search_events WHERE tenant_id = $1 AND subscription_id = $2 AND source_event_id = $3 AND event_type = 'search_alert_consent_updated'`,
      [input.tenantId, current.id, input.sourceEventId],
    )) return savedConsent(current);
    const options = await readHomesAlertPreferenceOptions(transaction);
    const preference = input.preference ?? current.notification_preference ?? options[0];
    if (!preference) throw new Error("Homes alert consent needs an alert preference.");
    if (!options.includes(preference)) throw new Error("Homes alert preference is not allowed.");
    if (input.consent && !preference) throw new Error("Homes alert consent needs an alert preference.");
    const nextVersion = Number(current.version) + 1;
    await transaction.execute(
      `UPDATE homes_search_subscriptions SET notification_preference = $1, notification_consent = $2,
         notification_consent_at = $3, notification_consent_event_id = $4, version = $5, updated_at = $6
       WHERE id = $7 AND tenant_id = $8`,
      [
        preference,
        input.consent,
        input.consent ? now : null,
        input.consent ? input.sourceEventId : null,
        nextVersion,
        now,
        current.id,
        input.tenantId,
      ],
    );
    await transaction.execute(
      `INSERT INTO homes_search_events (
         id, tenant_id, subscription_id, participant_id, actor_id, event_type, from_status, to_status,
         subscription_version, source_event_id, trace_id, metadata_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'search_alert_consent_updated', $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (tenant_id, subscription_id, source_event_id, event_type) DO NOTHING`,
      [randomUUID(), input.tenantId, current.id, input.participantId, `participant:${input.participantId}`,
        current.status, current.status, nextVersion, input.sourceEventId, input.traceId ?? `mobile:${input.sourceEventId}`,
        JSON.stringify({ notificationConsent: input.consent, notificationPreference: preference }), now],
    );
    if (!input.consent) {
      await transaction.execute(`UPDATE homes_mobile_notifications SET status='suppressed', updated_at=$1
        WHERE tenant_id=$2 AND participant_id=$3 AND kind='match_alert' AND status IN ('queued','failed')
        AND ((target_type='search' AND target_id=$4) OR (target_type='match' AND target_id IN
          (SELECT id FROM homes_matches WHERE tenant_id=$2 AND subscription_id=$4)))`, [now,input.tenantId,input.participantId,current.id]);
      await transaction.execute(
        `UPDATE homes_match_alerts SET status = 'suppressed', updated_at = $1
          WHERE tenant_id = $2 AND status IN ('pending', 'reconciling')
            AND match_id IN (SELECT id FROM homes_matches WHERE tenant_id = $2 AND subscription_id = $3)`,
        [now, input.tenantId, current.id],
      );
    }
    const updated = await transaction.queryOne<AlertConsentRow>(
      `SELECT id, tenant_id, participant_id, status, area_label, apartment_type, notification_consent,
              notification_preference, notification_consent_at, version, updated_at
         FROM homes_search_subscriptions WHERE id = $1 AND tenant_id = $2`,
      [current.id, input.tenantId],
    );
    if (!updated) throw new Error("Homes search could not be read after the consent update.");
    return savedConsent(updated);
  });
}

function savedConsent(row: AlertConsentRow): HomesAlertConsent {
  return {
    searchId: row.id,
    status: row.status,
    ...(row.area_label ? { areaLabel: row.area_label } : {}),
    ...(row.apartment_type ? { apartmentType: row.apartment_type } : {}),
    notificationConsent: row.notification_consent,
    ...(row.notification_preference ? { notificationPreference: row.notification_preference } : {}),
    ...(row.notification_consent_at ? { notificationConsentAt: row.notification_consent_at } : {}),
    version: Number(row.version),
    updatedAt: row.updated_at,
  };
}
