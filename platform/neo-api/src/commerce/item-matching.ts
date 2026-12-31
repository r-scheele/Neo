import { randomUUID } from "node:crypto";
import { legacyAlertOverlap } from "../neo-core/demand-alerts";
import { listDemandCandidates, lockCurrentDemand, withinPriceCeiling, type DemandRequirements } from "../neo-core/demand-requests";
import { enqueueMatch, MATCH_CONTRACT, MATCH_DOMAIN, type MatchJob } from "../neo-core/item-match-jobs";
import type { AppDatabase } from "../shared/db";
import { DeferredCommandError, isRetryablePostgresError, TransientProviderError } from "../shared/durable-queue";
import type { ChannelRoute } from "../shared/platform/channel-routing";
import { publishNotificationIntent, supersedeWaitingIntents } from "../shared/notifications/store";
import { getNotificationPermission, getNotificationPreferences, notificationRouteBinding, notificationParticipant, syncNotificationInbox, withNotificationParticipant } from "../shared/notifications/preferences";
import { defineDomainQueueRegistration, DOMAIN_QUEUE_REGISTRATION_VERSION } from "../shared/platform/domain-queue";
import { listItemCandidates, lockCurrentPersonalItem, type PublicPersonalItem } from "./personal-items";

type Approval = (tx: AppDatabase, reference: string, version: number) => Promise<boolean>;
type Pair = { participantId: string; requestId: string; requestVersion: number; reference: string; itemVersion: number };
type Keys = { product: string; name: string; model: string | null; variant: string | null; size: string | null; area: string;
  item_variant: string | null; item_size: string | null; item_area: string };

export function evaluateMatch(want: DemandRequirements, item: PublicPersonalItem, keys: Keys) {
  if (!keys.product || (keys.product !== keys.name && keys.product !== keys.model) || !(item.quantity >= 1)
    || !withinPriceCeiling(want.priceCeiling, item.priceKobo)) return;
  const reasons = ["product_exact", "available", want.priceCeiling ? "price_within_ceiling" : "no_price_limit"];
  if (want.condition !== "any") {
    if (!want.condition || want.condition !== item.condition) return;
    reasons.push("condition_exact");
  }
  if (want.storageGb !== undefined) {
    if (want.storageGb !== item.storageGB) return;
    reasons.push("storage_exact");
  }
  if (want.variant !== undefined) {
    if (!keys.variant || keys.variant !== keys.item_variant) return;
    reasons.push("variant_exact");
  }
  if (want.size !== undefined) {
    if (!keys.size || keys.size !== keys.item_size) return;
    reasons.push("size_exact");
  }
  if (want.location?.flexibility !== "anywhere") {
    if (want.location?.flexibility !== "this_area" || !keys.area || keys.area !== keys.item_area) return;
    reasons.push("area_same");
  }
  return reasons;
}

async function currentMatch(tx: AppDatabase, pair: Pair, approved: Approval) {
  const { participantId, requestId, requestVersion, reference, itemVersion } = pair;
  const demand = await lockCurrentDemand(tx, requestId, requestVersion);
  if (!demand || demand.participantId !== participantId) return;
  const item = await lockCurrentPersonalItem(tx, reference, itemVersion, participantId);
  if (!item || !await approved(tx, reference, itemVersion)) return;
  const want = demand.requirements;
  const reasons = await matchReasons(tx, participantId, want, item);
  if (reasons) return { reasons, item, notify: want.notify };
}

async function matchReasons(tx: AppDatabase, participantId: string, want: DemandRequirements, item: PublicPersonalItem) {
  if (await tx.queryOne(`SELECT 1 FROM personal_web_submissions s JOIN item_blocks b ON b.tenant_id=s.tenant_id
    WHERE s.reference=$1 AND ((b.blocker_id=$2 AND b.blocked_id=s.user_id)
      OR (b.blocked_id=$2 AND b.blocker_id=s.user_id))`, [item.reference, participantId])) return;
  const keys = await tx.queryOne<Keys>(`SELECT neo_match_key($1) AS product, neo_match_key($2) AS name,
    neo_match_key($3) AS model, neo_match_key($4) AS variant, neo_match_key($5) AS item_variant,
    neo_match_key($6) AS size, neo_match_key($7) AS item_size, neo_match_key($8) AS area, neo_match_key($9) AS item_area`,
  [want.product, item.name, item.model, want.variant, item.variant, want.size, item.size, want.location?.area, item.area]);
  return evaluateMatch(want, item, keys!);
}

// A one-off browse does not create a demand, a saved match or notification consent.
export async function browsePersonalItem(tx: AppDatabase, tenantId: string, buyer: string, want: DemandRequirements,
  resolve: PublicItemLink) {
  // Page by the indexed product key and reference. One extra row distinguishes a partial scan.
  const pageSize = 12;
  let after = "";
  for (let page = 0; page < 2; page++) {
    const rows = await tx.query<{ reference: string; version: number; alias: string }>(
      `SELECT i.reference, i.version, l.alias FROM neo_personal_items i
       JOIN personal_item_links l ON l.reference=i.reference AND l.tenant_id=$1 AND l.revoked_at IS NULL
       JOIN personal_web_submissions s ON s.reference=i.reference AND s.tenant_id=l.tenant_id AND s.user_id=i.participant_id
       WHERE i.state='published' AND i.participant_id<>$2 AND i.expires_at>clock_timestamp() AND i.reference>$4
         AND (neo_match_key(i.web_facts->>'name')=neo_match_key($3) OR neo_match_key(i.web_facts->>'model')=neo_match_key($3))
         AND ($5::int IS NULL OR i.web_facts->'storageGB'=to_jsonb($5::int))
         AND ($6='any' OR i.web_facts->>'condition'=$6)
         AND ($7::text IS NULL OR neo_match_key(i.web_facts->>'area')=neo_match_key($7))
         AND NOT EXISTS (SELECT 1 FROM neo_item_matches m WHERE m.participant_id=$2 AND m.reference=i.reference AND m.declined_at IS NOT NULL)
       ORDER BY i.reference LIMIT $8`, [tenantId, buyer, want.product, after, want.storageGb, want.condition,
        want.location?.flexibility === "this_area" ? want.location.area : null, pageSize + 1]);
    for (const row of rows.slice(0, pageSize)) {
      after = row.reference;
      const item = await lockCurrentPersonalItem(tx, row.reference, row.version, buyer);
      if (!item || !await matchReasons(tx, buyer, want, item) || await declined(tx, buyer, row.reference)) continue;
      const url = await resolve(tx, row.reference, row.version);
      if (url && URL.canParse(url) && new URL(url).pathname === `/i/${row.alias}/v/${row.version}`) return { item, url };
    }
    if (rows.length <= pageSize) return;
  }
  return "partial";
}

// A buyer may disappear between page selection and acquisition of the canonical lock.
// Skip that candidate without losing the rest of the page. Preserve all database failures.
async function withBuyer<T>(db: AppDatabase, participantId: string, action: (tx: AppDatabase, phone: string) => Promise<T>) {
  try {
    return await withNotificationParticipant(db, participantId, action);
  } catch (error) {
    if (error instanceof Error && error.message === "Notification participant not found."
      && !await notificationParticipant(db, participantId)) return;
    throw error;
  }
}

async function storePair(db: AppDatabase, pair: Pair, approved: Approval, alerts: AlertOptions | undefined, digest: boolean) {
  return withBuyer(db, pair.participantId, async (tx, phone) => {
    // Commit one batch before taking any seller locks. The page retries after releasing the buyer.
    const eligible = alerts && (!alerts.recipients || alerts.recipients.has(phone));
    if (eligible && !await syncNotificationInbox(tx, pair.participantId, phone)) return "inbox_pending";
    const match = await currentMatch(tx, pair, approved);
    if (!match) return;
    await tx.execute(`INSERT INTO neo_item_matches
      (id, participant_id, request_id, reference, request_version, item_version, rule_version, reasons)
      VALUES ($1,$2,$3,$4,$5,$6,1,$7)
      ON CONFLICT (request_id, reference) DO UPDATE SET request_version=excluded.request_version,
        item_version=excluded.item_version, rule_version=excluded.rule_version, reasons=excluded.reasons, updated_at=clock_timestamp()
      WHERE (neo_item_matches.request_version, neo_item_matches.item_version, neo_item_matches.rule_version)
        IS DISTINCT FROM (excluded.request_version, excluded.item_version, excluded.rule_version)`,
    [randomUUID(), pair.participantId, pair.requestId, pair.reference, pair.requestVersion, pair.itemVersion, JSON.stringify(match.reasons)]);
    if (eligible && match.notify && match.notify !== "none") {
      await decideAlert(tx, pair.participantId, match.item, alerts, digest || match.notify === "daily_digest");
    }
  });
}

// A stored row is history, never proof of eligibility. The caller supplies the resolved buyer.
export async function readCurrentMatch(db: AppDatabase, participantId: string, id: string, approved?: Approval) {
  if (!approved) return;
  return withBuyer(db, participantId, async tx => {
    const pair = await tx.queryOne<Pair>(`SELECT participant_id AS "participantId", request_id AS "requestId",
      request_version AS "requestVersion", reference, item_version AS "itemVersion"
      FROM neo_item_matches m WHERE id=$1 AND participant_id=$2 AND NOT EXISTS
        (SELECT 1 FROM neo_item_matches d WHERE d.participant_id=$2 AND d.reference=m.reference AND d.declined_at IS NOT NULL)`,
    [id, participantId]);
    if (!pair) return;
    const reasons = (await currentMatch(tx, pair, approved))?.reasons;
    if (reasons) return { id, reference: pair.reference, version: pair.itemVersion, reasons };
  });
}

export function declineMatch(db: AppDatabase, participantId: string, id: string) {
  return withBuyer(db, participantId, async tx => {
    await tx.execute(`UPDATE neo_item_matches SET declined_at=clock_timestamp(), updated_at=clock_timestamp()
      WHERE participant_id=$1 AND declined_at IS NULL AND reference=(
        SELECT reference FROM neo_item_matches WHERE id=$2 AND participant_id=$1)`, [participantId, id]);
  });
}

const PAGE = 200;

function deferMatching(): never {
  throw new DeferredCommandError(new Date(Date.now() + 1_000).toISOString(), "Buyer inbox still pending.");
}

async function matchItem(db: AppDatabase, job: MatchJob & { reference: string }, approved: Approval, alerts?: AlertOptions) {
  const subject = await db.queryOne<{ name: string; model: string }>(`SELECT neo_match_key(web_facts->>'name') AS name,
    neo_match_key(web_facts->>'model') AS model FROM neo_personal_items
    WHERE reference=$1 AND version=$2 AND state='published' AND expires_at > now()`, [job.reference, job.version]);
  if (!subject) return;
  const page = await listDemandCandidates(db, [subject.name, subject.model].filter(Boolean), job.after, PAGE);
  const pending = new Set<string>();
  for (const row of page) {
    if (pending.has(row.participantId)) continue;
    const result = await storePair(db, { participantId: row.participantId, requestId: row.requestId, requestVersion: row.version,
      reference: job.reference, itemVersion: job.version }, approved, alerts, false);
    if (result === "inbox_pending") pending.add(row.participantId);
  }
  if (pending.size) deferMatching();
  if (page.length === PAGE) await enqueueMatch(db, { ...job, after: page[PAGE - 1].requestId });
}

async function matchDemand(db: AppDatabase, job: MatchJob & { requestId: string }, approved: Approval, alerts?: AlertOptions) {
  const subject = await db.queryOne<{ product: string; participantId: string }>(`SELECT neo_match_key(requirements->>'product') AS product,
    participant_id AS "participantId" FROM neo_demand_requests
    WHERE id=$1 AND version=$2 AND state='active' AND expires_at > now()`, [job.requestId, job.version]);
  if (!subject?.product) return;
  const page = await listItemCandidates(db, subject.product, job.after, PAGE);
  for (const row of page) {
    const result = await storePair(db, { participantId: subject.participantId, requestId: job.requestId, requestVersion: job.version,
      reference: row.reference, itemVersion: row.version }, approved, alerts, true);
    if (result === "inbox_pending") deferMatching();
  }
  if (page.length === PAGE) await enqueueMatch(db, { ...job, after: page[PAGE - 1].reference });
}

export function itemMatchingQueue(approved?: Approval, alerts?: AlertOptions) {
  async function handle(db: AppDatabase, command: { payload: unknown }) {
    if (!approved) return;
    const job = command.payload as MatchJob;
    try {
      if ("reference" in job) await matchItem(db, job, approved, alerts);
      else await matchDemand(db, job, approved, alerts);
    } catch (error) {
      if (isRetryablePostgresError(error)) throw new TransientProviderError("Matching records busy.");
      throw error;
    }
  }
  return defineDomainQueueRegistration({
    schemaVersion: DOMAIN_QUEUE_REGISTRATION_VERSION, domain: MATCH_DOMAIN,
    eventContractVersion: MATCH_CONTRACT, commandContractVersion: MATCH_CONTRACT,
    inbox: {}, outbox: { match_item: handle, match_demand: handle },
  });
}

type PublicItemLink = (tx: AppDatabase, reference: string, version: number) => Promise<string | undefined>;
type AlertOptions = { routes: ReadonlyMap<string, ChannelRoute>; environment: string; recipients?: ReadonlySet<string>; publicItemLink: PublicItemLink };

async function currentLink(tx: AppDatabase, resolve: PublicItemLink, reference: string, version: number) {
  const value = await resolve(tx, reference, version);
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === "https:" && !url.username && !url.password) return value;
}

async function declined(tx: AppDatabase, buyer: string, reference: string) {
  return tx.queryOne("SELECT 1 FROM neo_item_matches WHERE participant_id=$1 AND reference=$2 AND declined_at IS NOT NULL", [buyer, reference]);
}

async function decideAlert(tx: AppDatabase, buyer: string, item: PublicPersonalItem, options: AlertOptions, digest: boolean) {
  const { reference, version } = item;
  if (await declined(tx, buyer, reference)) return;
  const preferences = await getNotificationPreferences(tx, buyer);
  if (preferences.optedOut || preferences.marketingOptedOut
    || !(await getNotificationPermission(tx, buyer, "purpose", "item_match_alerts"))?.granted) return;
  const windows = await tx.query<{ route_id: string; route_binding: string }>(
    "SELECT route_id, route_binding FROM neo_notification_windows WHERE participant_id=$1 ORDER BY last_inbound_at DESC, route_id", [buyer]);
  const route = windows.find(row => {
    const candidate = options.routes.get(row.route_id);
    return candidate?.enabled && candidate.environment === options.environment && candidate.channel === "whatsapp"
      && candidate.domain === "commerce" && notificationRouteBinding(candidate) === row.route_binding;
  });
  if (!route || !await currentLink(tx, options.publicItemLink, reference, version)) return;

  const prior = await tx.query<{ version: string; attempted: boolean; waiting: boolean; price: number | null }>(
    `SELECT split_part(i.deduplication_key, ':', 3) AS version,
      EXISTS (SELECT 1 FROM neo_notification_attempts a WHERE a.delivery_id=i.delivery_id AND a.state <> 'rejected') AS attempted,
      (i.delivery_id IS NULL OR d.state IN ('queued','deferred')) AS waiting,
      (v.facts->>'priceKobo')::bigint AS price
     FROM neo_notification_intents i LEFT JOIN neo_notification_deliveries d ON d.id=i.delivery_id
     LEFT JOIN neo_personal_item_versions v ON v.reference=$2 AND v.version::text=split_part(i.deduplication_key, ':', 3)
     WHERE i.participant_id=$1 AND i.purpose='item_match_alerts' AND i.supersede_key=$2 AND i.suppressed_reason IS NULL`,
    [buyer, reference]);
  if (prior.some(row => row.attempted ? row.price === null || Number(row.price) <= item.priceKobo
    : row.waiting && row.version === String(version))) return;
  const previous = await tx.queryOne<{ count: number }>(
    "SELECT count(*)::int AS count FROM neo_notification_intents WHERE participant_id=$1 AND purpose='item_match_alerts' AND supersede_key=$2",
    [buyer, reference]);
  await supersedeWaitingIntents(tx, buyer, reference, version);
  await publishNotificationIntent(tx, {
    version: 1, participantId: buyer, routeId: route.route_id, purpose: "item_match_alerts", eventType: "item_match",
    data: { count: 1, reference }, priority: "normal", delivery: { mode: digest ? "daily_digest" : "immediate" },
    supersedeKey: reference, deduplicationKey: `item-match:${reference}:${version}:${previous!.count}`,
    expiresAt: item.expiresAt, sensitivity: "public", language: "en", cost: { estimatedMinor: null, currency: "NGN" },
    correlationId: randomUUID(),
  });
}

// Called under the notification participant lock. No earlier pair or approval proves current eligibility.
export function itemMatchRelevance(approved: Approval, publicItemLink: PublicItemLink) {
  return async (tx: AppDatabase, participantId: string, reference: string, itemVersion: number) => {
    if (await declined(tx, participantId, reference)) return;
    const requests = await tx.query<{ id: string; version: number }>(
      `SELECT id, version FROM neo_demand_requests WHERE participant_id=$1 AND state='active'
        AND expires_at > clock_timestamp() AND requirements->>'notify' IN ('each_match','daily_digest') ORDER BY id`, [participantId]);
    for (const request of requests) {
      const pair = { participantId, reference, itemVersion, requestId: request.id, requestVersion: request.version };
      // An older saved search for the same thing may have appeared since the choice. One alert route only.
      if ((await legacyAlertOverlap(tx, participantId, request.id)).length) continue;
      if (await currentMatch(tx, pair, approved)) return (await currentLink(tx, publicItemLink, reference, itemVersion)) ?? null;
    }
  };
}
