import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { binding, simulatePropertyWatchPass } from "./property-watch-worker";

export type PropertyWatchSweepTarget = Omit<Parameters<typeof simulatePropertyWatchPass>[1], "userId">;

/**
 * Runs the property watch pass for one bounded page of registered people. Without `deliver` it only records, on a
 * test route. With `deliver` it also publishes notifications, on a local, test or staging route; it never sends.
 * Pass the returned `after` to the next call. An empty value means the round is complete.
 */
export async function sweepPropertyWatches(db: AppDatabase, target: PropertyWatchSweepTarget, now: string,
  { after = "", limit = 20 }: { after?: string; limit?: number } = {}) {
  const size = Math.min(Math.max(Math.trunc(limit) || 1, 1), 100);
  const { route, homesTenantId } = target;
  // Refuse before reading anyone, so a live or switched-off route learns no IDs, cursor or counts.
  if (!route.enabled || (route.environment !== "test" && !(target.deliver && ["local", "staging"].includes(route.environment)))) return { people: 0, captures: 0, failed: 0, after: "" };
  // A registration counts only under the exact binding it was made with (route, account, address and tenants).
  // The binding is a hash, so it is checked here, before a person can take a place in the page or become the cursor.
  // Limitation: `limit` bounds the people served, not the people read. When bindings do not match, one call can read
  // every registered person on this route and Homes tenant, 100 at a time. Acceptable for simulation only.
  const people: string[] = [];
  for (let from = after; people.length < size;) {
    const batch = await db.query<{ userId: string; registered: { version: number; key: string }[] }>(`SELECT e.actor_id AS "userId",
        json_agg(json_build_object('version', s.version, 'key', e.trace_id)) AS registered
      FROM homes_search_events e JOIN homes_search_subscriptions s ON s.id=e.subscription_id AND s.tenant_id=e.tenant_id
        AND s.version=e.subscription_version
      WHERE e.event_type='commerce_watch_registered' AND s.tenant_id=$1 AND s.source_route_id=$2 AND s.status='active'
        AND s.commerce_watch_step='watching' AND s.notification_consent AND (s.expires_at IS NULL OR s.expires_at>$3)
        AND e.actor_id>$4 GROUP BY e.actor_id ORDER BY e.actor_id LIMIT 100`, [homesTenantId, route.routeId, now, from]);
    for (const { userId, registered } of batch) {
      if (people.length < size && registered.some(({ version, key }) => key === binding({ route, homesTenantId, userId }, version)))
        people.push(userId);
    }
    if (batch.length < 100) break;
    from = batch[batch.length - 1]!.userId;
  }
  let captures = 0;
  let failed = 0;
  for (const userId of people) {
    // One person's failure must not hold back the people after them. The next round tries again.
    try { captures += await simulatePropertyWatchPass(db, { route, homesTenantId, userId, deliver: target.deliver, covered: target.covered }, now); }
    catch { failed += 1; }
  }
  return { people: people.length, captures, failed, after: people.length === size ? people[size - 1]! : "" };
}
