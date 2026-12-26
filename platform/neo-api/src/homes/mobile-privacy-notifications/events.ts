import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../shared/db";
import {
  HOMES_DEVICE_NOTIFICATION_COPY,
  HOMES_SEARCH_ALERTS_LIVE_SQL,
  readHomesNotificationPreferences,
  type HomesNotificationPreference,
} from "./notifications";

/**
 * Projects canonical Homes events. Foundation can call this before its delivery worker.
 * The read starts from the person's own matches, so its cost does not follow everyone's event history.
 */
export async function syncHomesMobileNotifications(db: AppDatabase, input: { tenantId: string; participantId: string; now?: string }): Promise<number> {
  const events = await db.query<{
    id: string; kind: HomesNotificationPreference["kind"]; target_type: string; target_id: string; search_id: string;
  }>(`WITH mine AS (
    SELECT id, subscription_id, lister_participant_id FROM homes_matches
      WHERE tenant_id=$1 AND (seeker_participant_id=$2 OR lister_participant_id=$2)
  ) SELECT * FROM (
    SELECT e.id, 'match_alert' AS kind, 'match' AS target_type, m.id AS target_id, m.subscription_id AS search_id
      FROM mine m JOIN homes_match_alerts a ON a.match_id=m.id AND a.tenant_id=$1
      JOIN homes_connection_events e ON e.tenant_id=$1 AND e.subject_type='alert' AND e.subject_id=a.id
      WHERE e.event_type='match_alert_queued' AND a.recipient_participant_id=$2 AND a.status<>'suppressed'
    UNION ALL
    SELECT e.id, 'interest_request', 'match', m.id, i.subscription_id
      FROM mine m JOIN homes_interests i ON i.match_id=m.id AND i.tenant_id=$1
      JOIN homes_connection_events e ON e.tenant_id=$1 AND e.subject_type='interest' AND e.subject_id=i.id
      WHERE e.event_type='interest_expressed' AND m.lister_participant_id=$2 AND i.status='expressed'
    UNION ALL
    SELECT e.id, 'connection_update', 'introduction', i.id, i.subscription_id
      FROM mine m JOIN homes_introductions i ON i.match_id=m.id AND i.tenant_id=$1
      JOIN homes_connection_events e ON e.tenant_id=$1 AND e.subject_type='introduction' AND e.subject_id=i.id
      WHERE e.event_type='mutual_consent_introduction_created'
        AND (i.seeker_participant_id=$2 OR i.lister_participant_id=$2)
    UNION ALL
    SELECT e.id, 'connection_update', 'match', m.id, m.subscription_id
      FROM mine m JOIN homes_connection_events e ON e.tenant_id=$1 AND e.subject_type='match' AND e.subject_id=m.id
      WHERE e.event_type='introduction_declined'
    UNION ALL
    SELECT e.id, 'connection_update', 'match', m.id, m.subscription_id
      FROM mine m JOIN homes_interests i ON i.match_id=m.id AND i.tenant_id=$1
      JOIN homes_connection_events e ON e.tenant_id=$1 AND e.subject_type='interest' AND e.subject_id=i.id
      WHERE e.event_type='interest_withdrawn'
  ) candidates WHERE NOT EXISTS (SELECT 1 FROM homes_mobile_notifications n
    WHERE n.tenant_id=$1 AND n.idempotency_key='canonical:' || candidates.id || ':' || $2)
  ORDER BY id LIMIT 200`, [input.tenantId,input.participantId]);
  if (events.length === 0) return 0;
  const now = input.now ?? new Date().toISOString();
  const preferences = new Map((await readHomesNotificationPreferences(db, input)).map((preference) => [preference.kind, preference.enabled]));
  // An unusable event still stops the run after the events before it are saved.
  const unusable = events.findIndex((event) => !preferences.has(event.kind) || !event.target_id.trim());
  const usable = unusable < 0 ? events : events.slice(0, unusable);
  // Ascending ids in event order keep the inbox tiebreak (created_at, id), because the batch shares one timestamp.
  const ids = usable.map(() => randomUUID()).sort();
  const rows = usable.map((event, index) => ({
    id: ids[index]!, kind: event.kind, ...HOMES_DEVICE_NOTIFICATION_COPY[event.kind], enabled: preferences.get(event.kind) === true,
    target_type: event.target_type, target_id: event.target_id, search_id: event.search_id,
    idempotency_key: `canonical:${event.id}:${input.participantId}`,
  }));
  // One statement on purpose: consent is read as the rows are written, and no search is locked, so a pause or an alert
  // being sent cannot deadlock with it. The person is locked first: an open that waited for an erasure saves nothing,
  // and an erasure that waited for an open deletes its rows. Event order keeps two opens at once from deadlocking.
  const inserted = rows.length === 0 ? [] : await db.query<{ status: string }>(
    `WITH person AS (SELECT id FROM homes_participants WHERE id=$3 AND tenant_id=$2 AND erased_at IS NULL FOR KEY SHARE)
     INSERT INTO homes_mobile_notifications
       (id,tenant_id,participant_id,kind,title,body,deep_link,target_type,target_id,payload_json,idempotency_key,status,delivery_channel,attempts,created_at,updated_at)
     SELECT id,$2,$3,kind,
         CASE WHEN live THEN title ELSE 'Notification paused' END,
         CASE WHEN live THEN body ELSE '' END,
         CASE WHEN live THEN '/homes/privacy-notifications/notification/' || id ELSE '/homes/privacy-notifications' END,
         target_type,target_id,'{}',idempotency_key,
         CASE WHEN live THEN 'queued' ELSE 'suppressed' END,'local',0,$4,$4
       FROM (SELECT r.*, r.enabled AND (r.kind<>'match_alert' OR EXISTS (SELECT 1 FROM homes_search_subscriptions s
             WHERE s.id=r.search_id AND s.tenant_id=$2 AND s.participant_id=$3 AND ${HOMES_SEARCH_ALERTS_LIVE_SQL})) AS live
           FROM jsonb_to_recordset($1::jsonb) AS r(id text,kind text,title text,body text,enabled boolean,target_type text,target_id text,search_id text,idempotency_key text)) events
       WHERE EXISTS (SELECT 1 FROM person)
       ORDER BY id
     ON CONFLICT (tenant_id,idempotency_key) DO NOTHING RETURNING status`,
    [JSON.stringify(rows), input.tenantId, input.participantId, now],
  );
  if (unusable >= 0) throw new Error(preferences.has(events[unusable]!.kind) ? "Homes notification needs a target." : "Homes notification kind is not supported.");
  return inserted.filter((row) => row.status === "queued").length;
}
