import { listReminders } from "../../../platform/neo-api/src/neo-core/reminders";
import { getPublicPersonalItem, eligibleOwner } from "../../../platform/neo-api/src/commerce/personal-items";
import { listHomesSearches } from "../../../platform/neo-api/src/homes/homes-searches";
import { listDemandRequests } from "../../../platform/neo-api/src/neo-core/demand-requests";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { canonicalEntryFromVerifiedRoute, canonicalParticipantPhoneKeyOf, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

// Whole messages only, so a sentence that merely mentions activity stays with its own workflow.
const INTENT = /^(?:what are you (?:(?:currently )?doing|working on|tracking|monitoring) for me|what are you monitoring|(?:show )?my activity)[\s?.!]*$/i;

export function activityIntent(event: WhatsAppInboundWebhookEvent): boolean {
  return event.messageType === "text" && !event.forwarded && INTENT.test(event.body?.trim() ?? "");
}

const unavailable = "I can’t show your activity here. Nothing was changed.";
const LIMIT = 5;
const notCovered = "This doesn’t cover orders, shop stock or support cases.";

const clean = (value: string | null | undefined, fallback: string) => value?.replace(/\s+/g, " ").trim().slice(0, 80) || fallback;

function section(title: string, lines: string[]): string | undefined {
  if (!lines.length) return;
  const more = lines.length > LIMIT ? [`…and ${lines.length - LIMIT} more.`] : [];
  return [`${title} (${lines.length}):`, ...lines.slice(0, LIMIT).map(line => "• " + line), ...more].join("\n");
}

/** Read-only. Every line comes from a stored record the sender owns or takes part in. */
export async function activityReply(tx: AppDatabase, event: WhatsAppInboundWebhookEvent, userId: string, now: string, remindersEnabled = false): Promise<string> {
  const route = event.channelRoute;
  if (!activityIntent(event) || !route?.enabled || route.domain !== "commerce" || route.channel !== "whatsapp") return unavailable;
  const context = canonicalEntryFromVerifiedRoute(route, event.fromPhoneNumber, event.eventId);
  if (!context || !await tx.queryOne(`SELECT 1 FROM users u WHERE u.id=$1 AND u.phone_number=$2 AND ${eligibleOwner}`,
    [userId, canonicalParticipantPhoneKeyOf(event.fromPhoneNumber)]) || (await resolveCanonicalParticipant(tx, context))?.userId !== userId) return unavailable;

  const requests = (await listDemandRequests(tx, userId, Date.parse(now))).flatMap(request => {
    const { product, variant, storageGb, size, notify } = request.requirements;
    const status = request.state === "draft" ? "waiting for your confirmation"
      : request.state === "paused" ? "paused"
      : request.state !== "active" ? undefined
      : notify === "each_match" ? "saved, you chose an alert for each match"
      : notify === "daily_digest" ? "saved, you chose a daily summary"
      : "saved, alerts off";
    const what = [product, variant, storageGb && `${storageGb}GB`, size && `size ${size}`].filter(Boolean).join(" ");
    return status ? [`${clean(what, "Unnamed item")}: ${status}`] : [];
  });

  const listings: string[] = [];
  for (const item of await tx.query<{ reference: string; state: string; name: string | null }>(
    `SELECT reference, state, COALESCE(web_facts->>'name', facts->>'name') AS name FROM neo_personal_items
     WHERE participant_id=$1 AND state IN ('draft','published','paused') AND (expires_at IS NULL OR expires_at > $2)
     ORDER BY reference`, [userId, now])) {
    // A published record can still be held back, so only the public reader decides what is live.
    const status = item.state === "draft" ? "draft, not public" : item.state === "paused" ? "paused"
      : await getPublicPersonalItem(tx, item.reference) ? "live" : "published, but not currently visible";
    listings.push(`${clean(item.name, "Unnamed item")}: ${status}`);
  }

  const homesSearches: string[] = [];
  const homesListings: string[] = [];
  // One Homes record per canonical user. Homes keeps its own tenant, so the Commerce route's does not filter it.
  const homes = await tx.queryOne<{ id: string; tenant_id: string }>(
    "SELECT id, tenant_id FROM homes_participants WHERE user_id=$1", [userId]);
  if (homes) {
    for (const search of await listHomesSearches(tx, { tenantId: homes.tenant_id, participantId: homes.id })) {
      if (search.status === "expired" || (search.expiresAt && search.expiresAt <= now)) continue;
      const status = search.status === "draft" ? "not finished" : search.status;
      homesSearches.push(`${clean([search.apartmentType, search.areaLabel].filter(Boolean).join(", "), "Home search")}: ${status}`);
    }
    for (const home of await tx.query<{ apartment_type: string | null; area_label: string | null; status: string }>(
      `SELECT apartment_type, area_label, status FROM homes_listings
       WHERE owner_participant_id=$1 AND tenant_id=$2 AND status IN ('draft','review','published')
         AND (expires_at IS NULL OR expires_at > $3) ORDER BY id`, [homes.id, homes.tenant_id, now])) {
      const status = home.status === "review" ? "in review" : home.status;
      homesListings.push(`${clean([home.apartment_type, home.area_label].filter(Boolean).join(", "), "Home")}: ${status}`);
    }
  }

  // Counts only: no other person, listing or price leaves the private pages.
  const offers = (await tx.queryOne<{ yours: number; theirs: number; agreed: number }>(
    `SELECT count(*) FILTER (WHERE i.state='pending' AND p.recipient_id=$2)::int AS yours,
       count(*) FILTER (WHERE i.state='pending' AND p.recipient_id<>$2)::int AS theirs,
       count(*) FILTER (WHERE i.state='accepted')::int AS agreed
     FROM item_interests i
     JOIN item_proposals p ON p.exchange_id=i.id AND p.revision=i.revision
     JOIN neo_personal_items item ON item.reference=i.reference AND item.version=i.listing_version
       AND item.state='published' AND item.expires_at > clock_timestamp()
     WHERE i.tenant_id=$1 AND $2 IN (i.buyer_id, i.owner_id) AND i.state<>'closed' AND i.expires_at > clock_timestamp()
       AND NOT EXISTS (SELECT 1 FROM item_blocks b WHERE b.tenant_id=$1
         AND ((b.blocker_id=i.buyer_id AND b.blocked_id=i.owner_id) OR (b.blocker_id=i.owner_id AND b.blocked_id=i.buyer_id)))
       AND (SELECT count(*) FROM users u WHERE u.id IN (i.buyer_id, i.owner_id) AND ${eligibleOwner}) = 2`,
    [route.tenantId, userId]))!;
  const conversations = [
    offers.yours && `${offers.yours} waiting for your reply`,
    offers.theirs && `${offers.theirs} waiting for the other person`,
    offers.agreed && `${offers.agreed} agreed to discuss`,
  ].filter(Boolean);

  const reminders = remindersEnabled && ["local", "test", "staging"].includes(route.environment)
    ? (await listReminders(tx, { context, routeId: route.routeId, now }))
      .filter(r => r.state !== "done" && r.state !== "cancelled")
      .map(r => clean(r.text, "Reminder") + " · " + (r.state === "sent" || r.state === "unconfirmed" ? "delivery unconfirmed"
        : r.state === "scheduled" && r.lastSend === "unconfirmed" ? "scheduled, last delivery unconfirmed" : r.state))
    : [];
  const sections = [
    section("Reminders", reminders),
    section("Saved requests", requests),
    section("Your personal listings", listings),
    section("Home searches", homesSearches),
    section("Your home listings", homesListings),
    conversations.length ? `Offer conversations: ${conversations.join(", ")}.` : undefined,
  ].filter(Boolean);
  return sections.length
    ? ["Here’s what I have for you right now.", ...sections, notCovered].join("\n\n")
    : `I don’t see an active saved request, personal listing, home search, home listing or offer conversation for you. ${notCovered}`;
}
