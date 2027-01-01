import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { ChannelRoute } from "../../../platform/neo-api/src/shared/platform/channel-routing";
import type { HomesSearchSubscription } from "../../../platform/neo-api/src/homes/homes-searches";
import { currentCommerceRentalMatch, evaluateHomesSearchMatches } from "../../../platform/neo-api/src/homes/homes-matching";
import { getNotificationPermission, getNotificationPreferences, notificationParticipant, notificationRouteBinding,
  syncNotificationInbox, withNotificationParticipant } from "../../../platform/neo-api/src/shared/notifications/preferences";
import { decideNotificationDelivery } from "../../../platform/neo-api/src/shared/notifications/policy";
import { publishNotificationIntent } from "../../../platform/neo-api/src/shared/notifications/store";
import { notificationDay } from "../../../platform/neo-api/src/shared/notifications/time";
import { HOMES_PREVIEW_TASK } from "../../../platform/neo-api/src/homes/homes-renter-journey";
import { propertyAlertsAllowed, propertyWatchIdentity } from "./property-watch";

/** With `deliver`, a match also becomes a notification for the notification worker. Without it, it is only recorded. */
type Audience = { route: ChannelRoute; homesTenantId: string; userId: string; deliver?: boolean;
  /** Whether a send to this phone is covered now. Delivery captures nothing without a yes. */
  covered?: (tx: AppDatabase, phone: string, at: string) => Promise<boolean> };
export function binding({ route, homesTenantId, userId }: Audience, version: number) {
  if (!route.enabled || !["local", "test", "staging"].includes(route.environment) || route.domain !== "commerce" || route.channel !== "whatsapp"
      || route.provider !== "meta" || ![route.tenantId, route.routeId, route.accountId, route.addressId, homesTenantId, userId].every(v => v?.trim())) return;
  return createHash("sha256").update(JSON.stringify([notificationRouteBinding(route), route.routeId, homesTenantId, userId, version])).digest("hex");
}

// Handoff under the confirming transaction. Never grant or restore a revoked purpose here.
export function simulatedWatchRegistration(audience: Audience) {
  return async (tx: AppDatabase, watch: HomesSearchSubscription) => {
    const key = binding(audience, watch.version);
    const { route, userId } = audience;
    const person = await notificationParticipant(tx, userId);
    if (!key || !person || watch.tenantId !== audience.homesTenantId || watch.sourceRouteId !== route.routeId
        || watch.conversationIdentity !== propertyWatchIdentity(route, userId) || !watch.notificationConsent || watch.status !== "active"
        || !await propertyAlertsAllowed(tx, userId, person.phone))
      throw new Error("Property watch unavailable.");
    const registration = await tx.queryOne(`INSERT INTO homes_search_events
      (id,tenant_id,subscription_id,participant_id,actor_id,event_type,subscription_version,source_event_id,trace_id,metadata_json,created_at)
      VALUES ($1,$2,$3,$4,$5,'commerce_watch_registered',$6,$7,$8,'{}',$9)
      ON CONFLICT (tenant_id,subscription_id,source_event_id,event_type) DO UPDATE SET trace_id=EXCLUDED.trace_id
      WHERE homes_search_events.trace_id=EXCLUDED.trace_id RETURNING id`,
      [randomUUID(), watch.tenantId, watch.id, watch.participantId, userId, watch.version, "watch:" + watch.version, key, watch.updatedAt]);
    if (!registration) throw new Error("Property watch route changed.");
  };
}

/**
 * For match `m`. True when this person already acted on the home, through any of their searches: showed interest, declined
 * it, asked about it or for its photos or video, asked for a visit or an inspection, or reported it. Saving it for later is not an answer. Each is
 * read from its own record, because a later change to the search can overwrite the status of the match. A staff task Neo
 * made by itself, when a photo failed as the person opened the home, is not an answer.
 */
const ANSWERED = `(EXISTS (SELECT 1 FROM homes_listing_reports a WHERE a.tenant_id=m.tenant_id AND a.listing_id=m.listing_id
    AND a.reporter_participant_id=m.seeker_participant_id)
  OR EXISTS (SELECT 1 FROM homes_inspection_requests a WHERE a.tenant_id=m.tenant_id AND a.listing_id=m.listing_id
    AND a.requester_participant_id=m.seeker_participant_id)
  OR EXISTS (SELECT 1 FROM homes_matches o WHERE o.tenant_id=m.tenant_id AND o.listing_id=m.listing_id
    AND o.seeker_participant_id=m.seeker_participant_id
    AND (EXISTS (SELECT 1 FROM homes_interests a WHERE a.tenant_id=o.tenant_id AND a.match_id=o.id
        AND a.seeker_participant_id=o.seeker_participant_id)
      OR EXISTS (SELECT 1 FROM homes_operations_tasks a WHERE a.tenant_id=o.tenant_id AND a.match_id=o.id
        AND NOT (a.kind='question' AND a.question=replace('${HOMES_PREVIEW_TASK}','{home}',left(o.listing_id,8))))
      OR EXISTS (SELECT 1 FROM homes_media_dispatches a WHERE a.tenant_id=o.tenant_id
        AND a.participant_id=o.seeker_participant_id AND a.match_id=o.id)
      OR EXISTS (SELECT 1 FROM homes_connection_events a WHERE a.tenant_id=o.tenant_id AND a.subject_type='match'
        AND a.subject_id=o.id AND a.event_type='match_declined'))))`;

/**
 * The match, only while the home is still available, this person's watch of it still stands on this route, and they have
 * not answered about the home. Delivery reads this again when it prepares a notice and just before it sends one.
 */
export async function watchedRental(tx: AppDatabase, audience: Audience, phone: string, matchId: string, now: string) {
  const { route, userId, homesTenantId } = audience;
  const match = await currentCommerceRentalMatch(tx, homesTenantId, matchId, now);
  if (!match) return;
  const registered = await tx.queryOne(`SELECT e.id FROM homes_search_events e
    JOIN homes_search_subscriptions s ON s.id=e.subscription_id AND s.tenant_id=e.tenant_id AND s.version=e.subscription_version
    JOIN homes_participants p ON p.id=s.participant_id AND p.tenant_id=s.tenant_id
    WHERE e.event_type='commerce_watch_registered' AND e.tenant_id=$1 AND e.subscription_id=$2 AND e.actor_id=$3
      AND e.trace_id=$4 AND s.source_route_id=$5 AND s.conversation_identity=$6 AND p.canonical_phone=$7
      AND p.erased_at IS NULL AND p.id=e.participant_id AND (p.user_id IS NULL OR p.user_id=$3)
      AND NOT EXISTS (SELECT 1 FROM homes_mobile_notification_preferences WHERE tenant_id=$1 AND participant_id=p.id
        AND kind='match_alert' AND enabled=FALSE) FOR SHARE OF p`,
    [homesTenantId, match.subscriptionId, userId, binding(audience, match.subscriptionVersion), route.routeId,
      propertyWatchIdentity(route, userId), phone]);
  if (!registered || await tx.queryOne(`SELECT 1 FROM homes_matches m WHERE m.id=$1 AND ${ANSWERED}`, [match.id])) return;
  return match;
}

/**
 * For match `m` and the person in $1. True when they never got a notice about this home because each one went out of
 * date before it was sent, and this match has had no notice yet. Any other state counts as told: queued, sent,
 * unknown, held, or stopped.
 */
const MISSED = `EXISTS (SELECT 1 FROM neo_notification_intents i LEFT JOIN neo_notification_deliveries d ON d.id=i.delivery_id
    WHERE i.participant_id=$1 AND (i.deduplication_key='property:'||m.listing_id OR starts_with(i.deduplication_key,'property:'||m.listing_id||':'))
    HAVING count(*)>0 AND bool_and(COALESCE(d.state='suppressed' AND d.reason_code='match_stale',FALSE) AND i.intent->'data'->>'reference'<>m.id))`;

// Consume durable Homes matches. Capture a reference only, never a phone, address or provider command.
export async function simulatePropertyAlert(db: AppDatabase, audience: Audience, matchId: string, now: string) {
  const { route, userId, homesTenantId } = audience;
  // Delivery is the only way anything outside test and local is captured.
  if (!audience.deliver && route.environment === "staging") return false;
  if (!binding(audience, 0) || !await notificationParticipant(db, userId)) return false;
  return withNotificationParticipant(db, userId, async (tx, phone) => {
    if (!await syncNotificationInbox(tx, userId, phone)) return false;
    const match = await watchedRental(tx, audience, phone, matchId, now);
    if (!match) return false;
    const grant = await getNotificationPermission(tx, userId, "purpose", "apartment_match_alerts");
    const preferences = await getNotificationPreferences(tx, userId);
    const window = await tx.queryOne<{ last: Date }>(`SELECT last_inbound_at AS last FROM neo_notification_windows
      WHERE participant_id=$1 AND route_id=$2 AND route_binding=$3`, [userId, route.routeId, notificationRouteBinding(route)]);
    const timezone = preferences.timezone ?? "Africa/Lagos";
    const day = notificationDay(now, timezone);
    const used = await tx.queryOne<{ n: number }>(`SELECT
      (SELECT count(*) FROM homes_search_events WHERE actor_id=$1 AND event_type='commerce_watch_simulated'
        AND NOT $4::boolean AND created_at >= $2 AND created_at < $3)
      + (SELECT count(*) FROM neo_notification_attempts a JOIN neo_notification_deliveries d ON d.id=a.delivery_id
        WHERE d.participant_id=$1 AND a.started_at >= $2::timestamptz AND a.started_at < $3::timestamptz
        AND a.state <> 'rejected') AS n`, [userId, day.start, day.end, audience.deliver === true]);
    // The unique event key already includes the subscription. Pausing or editing creates a new match for the same home.
    // That match gets its own key only when the earlier notice never left.
    const again = audience.deliver && await tx.queryOne(`SELECT m.id FROM homes_matches m WHERE m.id=$2 AND ${MISSED}`, [userId, match.id]);
    const key = "property:" + match.listingId + (again ? ":" + match.id : "");
    const decision = decideNotificationDelivery({
      intents: [{ version: 1, eventType: "task_progress", data: { phase: "completed", count: 1 }, participantId: userId,
        routeId: route.routeId, purpose: "apartment_match_alerts", priority: "normal", delivery: { mode: "immediate" },
        timezone, deduplicationKey: key, expiresAt: day.end, sensitivity: "private", language: "en",
        cost: { estimatedMinor: 0, currency: "NGN" }, correlationId: match.id }],
      route, now, preferences, consent: grant?.granted === true, purposePausedUntil: grant?.pausedUntil,
      purposeWeekendsOnly: grant?.weekendsOnly, identityValid: true, taskRelevant: true, entitled: false,
      superseded: false, duplicate: false, lastInboundAt: window?.last.toISOString(), sentToday: Number(used?.n ?? 0),
      providerEligible: true, budgetAvailable: true, templates: [], maxTemplateAgeMs: 0,
    });
    if (decision.eligibility.mode !== "in_session") return false;
    // A capture uses up this home for this person, so an uncovered send is left for a later pass.
    if (audience.deliver && await audience.covered?.(tx, phone, now) !== true) return false;
    const captured = await tx.queryOne(`INSERT INTO homes_search_events
      (id,tenant_id,subscription_id,participant_id,actor_id,event_type,subscription_version,source_event_id,trace_id,metadata_json,created_at)
      VALUES ($1,$2,$3,$4,$5,'commerce_watch_simulated',$6,$7,$7,'{}',$8) ON CONFLICT DO NOTHING RETURNING id`,
      [randomUUID(), homesTenantId, match.subscriptionId, match.seekerParticipantId, userId, match.subscriptionVersion, key, now]);
    if (!captured) return false;
    // One notice per person and home, whichever of their searches found it.
    if (audience.deliver && !await tx.queryOne(`SELECT 1 FROM neo_notification_intents
      WHERE participant_id=$1 AND deduplication_key=$2`, [userId, key])) {
      await publishNotificationIntent(tx, { version: 1, eventType: "property_match", data: { reference: match.id },
        participantId: userId, routeId: route.routeId, purpose: "apartment_match_alerts", priority: "normal",
        delivery: { mode: "immediate" }, timezone, deduplicationKey: key, sensitivity: "private", language: "en",
        expiresAt: new Date(Date.parse(now) + 86_400_000).toISOString(),
        cost: { estimatedMinor: null, currency: "NGN" }, correlationId: match.id }, now);
    }
    return true;
  });
}

// A fresh worker starts from persisted matches and registration events, with no in-memory cursor.
export async function simulatePropertyWatchPass(db: AppDatabase, audience: Audience, now: string) {
  if (!binding(audience, 0)) return 0;
  const { userId, route, homesTenantId } = audience;
  if (!audience.deliver && route.environment === "staging") return 0;
  const registrations = await db.query<{ id: string; version: number; trace_id: string }>(`SELECT s.id,s.version,e.trace_id
    FROM homes_search_subscriptions s JOIN homes_search_events e ON e.subscription_id=s.id AND e.tenant_id=s.tenant_id
      AND e.subscription_version=s.version AND e.event_type='commerce_watch_registered'
    WHERE e.actor_id=$1 AND s.tenant_id=$2 AND s.source_route_id=$3 AND s.status='active' AND s.commerce_watch_step='watching'
      AND s.notification_consent AND (s.expires_at IS NULL OR s.expires_at>$4) AND s.conversation_identity=$5
      AND NOT EXISTS (SELECT 1 FROM homes_search_events r WHERE r.tenant_id=s.tenant_id AND r.subscription_id=s.id
        AND r.event_type='commerce_watch_refreshed' AND r.subscription_version=s.version)`,
    [userId, homesTenantId, route.routeId, now, propertyWatchIdentity(route, userId)]);
  for (const search of registrations) {
    if (search.trace_id !== binding(audience, search.version)) continue;
    const key = "refresh:" + search.version;
    await evaluateHomesSearchMatches(db, { tenantId: homesTenantId, subscriptionId: search.id, routeId: route.routeId,
      channelAddress: { businessAccountId: route.accountId, phoneNumberId: route.addressId },
      sourceEventId: "watch:" + search.id + ":" + search.version, traceId: search.trace_id, now });
    await db.execute(`INSERT INTO homes_search_events
      (id,tenant_id,subscription_id,participant_id,actor_id,event_type,subscription_version,source_event_id,trace_id,metadata_json,created_at)
      SELECT $1,tenant_id,id,participant_id,$2,'commerce_watch_refreshed',version,$3,$3,'{}',$4
      FROM homes_search_subscriptions WHERE id=$5 AND tenant_id=$6 AND version=$7 AND status='active'
      ON CONFLICT DO NOTHING`, [randomUUID(), userId, key, now, search.id, homesTenantId, search.version]);
  }
  const matches = await db.query<{ id: string }>(`SELECT m.id FROM homes_matches m
    JOIN homes_search_events e ON e.tenant_id=m.tenant_id AND e.subscription_id=m.subscription_id
      AND e.subscription_version=m.subscription_version AND e.event_type='commerce_watch_registered'
    JOIN homes_search_subscriptions s ON s.id=m.subscription_id AND s.tenant_id=m.tenant_id AND s.version=m.subscription_version
    WHERE e.actor_id=$1 AND m.tenant_id=$2 AND s.source_route_id=$3 AND s.status='active' AND m.status='eligible' AND NOT ${ANSWERED}
      AND (NOT EXISTS (SELECT 1 FROM homes_search_events c WHERE c.tenant_id=m.tenant_id AND c.subscription_id=m.subscription_id
        AND c.event_type='commerce_watch_simulated' AND c.source_event_id='property:'||m.listing_id)
        OR $4::boolean AND ${MISSED})
    ORDER BY m.created_at,m.id`, [audience.userId, audience.homesTenantId, audience.route.routeId, audience.deliver === true]);
  let captures = 0;
  for (const { id } of matches) if (await simulatePropertyAlert(db, audience, id, now)) captures++;
  return captures;
}
