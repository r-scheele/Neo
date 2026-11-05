import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../shared/db";
import { enqueueHomesDeviceNotification, type HomesNotificationPreference } from "./notifications";

/** Projects canonical Homes events. Foundation can call this before its delivery worker. */
export async function syncHomesMobileNotifications(db: AppDatabase, input: { tenantId: string; participantId: string; now?: string }): Promise<number> {
  const events = await db.query<{
    id: string; kind: HomesNotificationPreference["kind"]; target_type: string; target_id: string; search_id: string;
  }>(`SELECT * FROM (
    SELECT e.id, 'match_alert' AS kind, 'match' AS target_type, a.match_id AS target_id, m.subscription_id AS search_id
      FROM homes_connection_events e JOIN homes_match_alerts a ON a.id=e.subject_id AND a.tenant_id=e.tenant_id
      JOIN homes_matches m ON m.id=a.match_id AND m.tenant_id=a.tenant_id
      WHERE e.tenant_id=$1 AND e.event_type='match_alert_queued' AND a.recipient_participant_id=$2 AND a.status<>'suppressed'
    UNION ALL
    SELECT e.id, 'interest_request', 'match', i.match_id, i.subscription_id
      FROM homes_connection_events e JOIN homes_interests i ON i.id=e.subject_id AND i.tenant_id=e.tenant_id
      JOIN homes_matches m ON m.id=i.match_id AND m.tenant_id=i.tenant_id
      WHERE e.tenant_id=$1 AND e.event_type='interest_expressed' AND m.lister_participant_id=$2 AND i.status='expressed'
    UNION ALL
    SELECT e.id, 'connection_update', 'introduction', i.id, i.subscription_id
      FROM homes_connection_events e JOIN homes_introductions i ON i.id=e.subject_id AND i.tenant_id=e.tenant_id
      WHERE e.tenant_id=$1 AND e.event_type='mutual_consent_introduction_created'
        AND (i.seeker_participant_id=$2 OR i.lister_participant_id=$2)
    UNION ALL
    SELECT e.id, 'connection_update', 'match', m.id, m.subscription_id
      FROM homes_connection_events e JOIN homes_matches m ON m.id=e.subject_id AND m.tenant_id=e.tenant_id
      WHERE e.tenant_id=$1 AND e.event_type='introduction_declined'
        AND (m.seeker_participant_id=$2 OR m.lister_participant_id=$2)
    UNION ALL
    SELECT e.id, 'connection_update', 'match', m.id, m.subscription_id
      FROM homes_connection_events e JOIN homes_interests i ON i.id=e.subject_id AND i.tenant_id=e.tenant_id
      JOIN homes_matches m ON m.id=i.match_id AND m.tenant_id=i.tenant_id
      WHERE e.tenant_id=$1 AND e.event_type='interest_withdrawn'
        AND (m.seeker_participant_id=$2 OR m.lister_participant_id=$2)
  ) candidates WHERE NOT EXISTS (SELECT 1 FROM homes_mobile_notifications n
    WHERE n.tenant_id=$1 AND n.idempotency_key='canonical:' || candidates.id || ':' || $2)
  ORDER BY id LIMIT 200`, [input.tenantId,input.participantId]);
  let created = 0;
  for (const event of events) {
    const result = await enqueueHomesDeviceNotification(db, { ...input, kind: event.kind,
      targetType: event.target_type, targetId: event.target_id, searchId: event.search_id,
      idempotencyKey: `canonical:${event.id}:${input.participantId}` });
    if (result.created) created++;
    if (result.suppressed) {
      const id=randomUUID();
      const now=input.now ?? new Date().toISOString();
      await db.execute(`INSERT INTO homes_mobile_notifications
        (id,tenant_id,participant_id,kind,title,body,deep_link,target_type,target_id,payload_json,idempotency_key,status,delivery_channel,attempts,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'Notification paused','','/homes/privacy-notifications',$5,$6,'{}',$7,'suppressed','local',0,$8,$8)
        ON CONFLICT (tenant_id,idempotency_key) DO NOTHING`,
        [id,input.tenantId,input.participantId,event.kind,event.target_type,event.target_id,`canonical:${event.id}:${input.participantId}`,now]);
    }
  }
  return created;
}
