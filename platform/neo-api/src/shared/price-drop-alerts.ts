import type { AppDatabase } from "./db";
import { setNotificationPurposeConsent, getNotificationPreferences, notificationParticipant, notificationRouteBinding, syncNotificationInbox, withNotificationParticipant } from "./notifications/preferences";
import { publishNotificationIntent } from "./notifications/store";
import type { ChannelRoute } from "./platform/channel-routing";
import { listBuyerSavedIntents, removeBuyerSavedIntent, saveBuyerIntent } from "./saved-intents";

export type WatchableVariant = { variantId: string; productId: string; title: string; variant: string; price: number };

/** A published, active Neo variant. Outside shops are never watched. */
export async function watchableVariant(db: AppDatabase, variantId: string): Promise<WatchableVariant | undefined> {
  const row = await db.queryOne<{ id: string; product_id: string; title: string; name: string; price: number }>(
    `SELECT v.id, v.product_id, p.title, v.name, v.price FROM product_variants v JOIN products p ON p.id = v.product_id
     WHERE v.id = $1 AND v.status = 'active' AND p.status = 'published'`, [variantId]);
  return row && { variantId: row.id, productId: row.product_id, title: row.title, variant: row.name, price: Number(row.price) };
}

// A watch's notices are keyed `price:<watch>:<n>`. Only one that reached the provider uses the watch up,
// whether it was accepted or refused there.
const noticeOf = (intent: string) => `n.participant_id = i.buyer_id AND n.deduplication_key LIKE 'price:' || ${intent} || ':%'`;
const SENT = `(EXISTS (SELECT 1 FROM neo_notification_attempts a WHERE a.delivery_id = n.delivery_id AND a.state <> 'rejected')
  OR EXISTS (SELECT 1 FROM neo_notification_deliveries refused WHERE refused.id = n.delivery_id
    AND refused.reason_code IN ('provider_rejected', 'provider_frequency_cap', 'provider_opt_out')))`;

/**
 * The tap that agrees: saves today's price and records consent. A watch that already had its notice starts afresh.
 * Returns "stopped" when the person has stopped Neo's messages, which a tap here does not undo.
 */
export async function startPriceWatch(db: AppDatabase, buyerId: string, variantId: string) {
  const found = await watchableVariant(db, variantId);
  if (!found) return undefined;
  if ((await getNotificationPreferences(db, buyerId)).optedOut) return "stopped" as const;
  return await db.withAdvisoryLock(`price-watch:${buyerId}:${variantId}`, async () => {
    const existing = (await listBuyerSavedIntents(db, buyerId)).find((intent) => intent.productVariantId === variantId);
    const used = existing && await db.queryOne(
      `SELECT 1 FROM buyer_saved_intents i JOIN neo_notification_intents n ON ${noticeOf("i.id")}
       WHERE i.id = $1 AND i.buyer_id = $2 AND ${SENT}`, [existing.id, buyerId]);
    if (existing && used) await removeBuyerSavedIntent(db, buyerId, existing.id);
    const intent = existing && !used ? existing : await saveBuyerIntent(db,
      { buyerId, intentType: "product", productId: found.productId, productVariantId: variantId });
    // Only an item tapped for is watched. An item saved another way, or watched before a stop, starts at today's price.
    if (intent.snapshot.priceWatch !== true) {
      intent.snapshot = { ...intent.snapshot, price: found.price, priceWatch: true };
      await db.execute("UPDATE buyer_saved_intents SET snapshot_json = $1 WHERE id = $2 AND buyer_id = $3",
        [JSON.stringify(intent.snapshot), intent.id, buyerId]);
    }
    await setNotificationPurposeConsent(db, buyerId, "price_drop_alerts", true);
    return { intent, found };
  });
}

// A consented watch whose variant is now cheaper than the price saved with it.
const DROPPED = `FROM buyer_saved_intents i
  JOIN product_variants v ON v.id = i.product_variant_id AND v.status = 'active'
  JOIN products p ON p.id = v.product_id AND p.status = 'published'
  JOIN neo_notification_permissions c ON c.participant_id = i.buyer_id AND c.scope = 'purpose'
    AND c.scope_key = 'price_drop_alerts' AND c.granted
  WHERE i.status = 'active' AND i.intent_type = 'product' AND i.snapshot_json::jsonb ->> 'priceWatch' = 'true' AND v.price < (i.snapshot_json::jsonb ->> 'price')::numeric`;

/** Stops one watch of this person's. The saved item itself is left as it was. */
export async function stopPriceWatch(db: AppDatabase, buyerId: string, intentId: string): Promise<boolean> {
  const changed = await db.execute(
    `UPDATE buyer_saved_intents SET snapshot_json = (snapshot_json::jsonb - 'priceWatch')::text
     WHERE id = $1 AND buyer_id = $2 AND snapshot_json::jsonb ->> 'priceWatch' = 'true'`, [intentId, buyerId]);
  return changed.changes > 0;
}

export async function priceStillDropped(db: AppDatabase, buyerId: string, intentId: string): Promise<boolean> {
  return Boolean(await db.queryOne(`SELECT 1 ${DROPPED} AND i.buyer_id = $1 AND i.id = $2`, [buyerId, intentId]));
}

/**
 * One bounded page: publishes a notice for each watched price that has fallen, only while the person's 24-hour window
 * is open and the send is covered. Anything else is left for a later pass. It never sends.
 * A notice that ended without being sent is published again only after the person next messages Neo.
 */
export async function sweepPriceDrops(db: AppDatabase, input: {
  route: ChannelRoute; covered: (tx: AppDatabase, phone: string, at: string) => Promise<boolean>;
}, now = new Date().toISOString(), after = ""): Promise<{ after: string; failed: number }> {
  // A watch is left alone while a notice waits, once one was sent, and until a message follows an unsent one.
  const rows = await db.query<{ id: string; buyer_id: string; earlier: number }>(
    `SELECT i.id, i.buyer_id, (SELECT count(*)::int FROM neo_notification_intents n WHERE ${noticeOf("i.id")}) AS earlier
     ${DROPPED} AND i.id > $1 AND NOT EXISTS (SELECT 1 FROM neo_notification_intents n
       LEFT JOIN neo_notification_deliveries d ON d.id = n.delivery_id
       WHERE ${noticeOf("i.id")} AND (${SENT}
         OR (n.suppressed_reason IS NULL AND (d.state IN ('queued', 'deferred') OR (d.id IS NULL AND n.expires_at > $2::timestamptz)))
         OR NOT EXISTS (SELECT 1 FROM neo_notification_windows w WHERE w.participant_id = i.buyer_id
           AND w.route_id = n.route_id AND w.last_inbound_at > n.created_at)))
     ORDER BY i.id LIMIT 50`, [after, now]);
  let failed = 0;
  for (const row of rows) {
    try {
      if (!await notificationParticipant(db, row.buyer_id)) continue;
      await withNotificationParticipant(db, row.buyer_id, async (tx, phone) => {
        if (!await syncNotificationInbox(tx, row.buyer_id, phone)) return;
        const window = await tx.queryOne(`SELECT 1 FROM neo_notification_windows
          WHERE participant_id = $1 AND route_id = $2 AND route_binding = $3 AND last_inbound_at > $4::timestamptz - interval '24 hours'`,
        [row.buyer_id, input.route.routeId, notificationRouteBinding(input.route), now]);
        if (!window || !await input.covered(tx, phone, now) || !await priceStillDropped(tx, row.buyer_id, row.id)) return;
        await publishNotificationIntent(tx, { version: 1, eventType: "price_drop", data: { reference: row.id },
          participantId: row.buyer_id, routeId: input.route.routeId, purpose: "price_drop_alerts", priority: "normal",
          delivery: { mode: "immediate" }, deduplicationKey: `price:${row.id}:${row.earlier}`, sensitivity: "private", language: "en",
          expiresAt: new Date(Date.parse(now) + 86_400_000).toISOString(),
          cost: { estimatedMinor: null, currency: "NGN" }, correlationId: row.id }, now);
      });
    } catch { failed += 1; }
  }
  return { after: rows.length === 50 ? rows.at(-1)!.id : "", failed };
}
