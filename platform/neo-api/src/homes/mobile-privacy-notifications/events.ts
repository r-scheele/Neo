import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../shared/db";
import {
  HOMES_DEVICE_NOTIFICATION_COPY,
  homesSearchAlertsLive,
  readHomesNotificationPreferences,
  type HomesNotificationPreference,
  type HomesSearchAlertState,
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
  const searchIds = [...new Set(usable.filter((event) => event.kind === "match_alert" && preferences.get(event.kind)).map((event) => event.search_id))];
  const save = async (on: AppDatabase): Promise<number> => {
    // Held until the save commits: a consent withdrawal waits, then suppresses these rows like any others.
    const searches = new Map(searchIds.length === 0 ? [] : (await on.query<HomesSearchAlertState & { id: string }>(
      `SELECT id, notification_consent, status, expires_at FROM homes_search_subscriptions
        WHERE id = ANY($1::text[]) AND tenant_id = $2 AND participant_id = $3 ORDER BY id FOR SHARE`,
      [searchIds, input.tenantId, input.participantId],
    )).map((search) => [search.id, search]));
    // One timestamp for the batch: ascending ids keep the inbox tiebreak (created_at, id) in event order.
    const ids = usable.map(() => randomUUID()).sort();
    const rows = usable.map((event, index) => {
      const id = ids[index]!;
      const allowed = preferences.get(event.kind) && (event.kind !== "match_alert" || homesSearchAlertsLive(searches.get(event.search_id), now));
      return {
        id, kind: event.kind, target_type: event.target_type, target_id: event.target_id,
        idempotency_key: `canonical:${event.id}:${input.participantId}`,
        ...(allowed
          ? { ...HOMES_DEVICE_NOTIFICATION_COPY[event.kind], deep_link: `/homes/privacy-notifications/notification/${id}`, status: "queued" }
          : { title: "Notification paused", body: "", deep_link: "/homes/privacy-notifications", status: "suppressed" }),
      };
    });
    // Rows go in event order, so two opens at once wait for each other instead of deadlocking.
    const inserted = await on.query<{ status: string }>(
      `INSERT INTO homes_mobile_notifications
         (id,tenant_id,participant_id,kind,title,body,deep_link,target_type,target_id,payload_json,idempotency_key,status,delivery_channel,attempts,created_at,updated_at)
       SELECT r.id,$2,$3,r.kind,r.title,r.body,r.deep_link,r.target_type,r.target_id,'{}',r.idempotency_key,r.status,'local',0,$4,$4
         FROM jsonb_to_recordset($1::jsonb) AS r(id text,kind text,title text,body text,deep_link text,target_type text,target_id text,idempotency_key text,status text)
       ON CONFLICT (tenant_id,idempotency_key) DO NOTHING RETURNING status`,
      [JSON.stringify(rows), input.tenantId, input.participantId, now],
    );
    return inserted.filter((row) => row.status === "queued").length;
  };
  const created = usable.length === 0 ? 0 : searchIds.length === 0 ? await save(db) : await db.transaction(save);
  if (unusable >= 0) throw new Error(preferences.has(events[unusable]!.kind) ? "Homes notification needs a target." : "Homes notification kind is not supported.");
  return created;
}
