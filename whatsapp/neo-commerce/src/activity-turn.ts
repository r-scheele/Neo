import { formatNaira } from "../../../platform/neo-api/src/homes/homes-costs";
import { describe as describeReminder } from "./task-conversation";
import type { PrivateReply } from "./private-presentation";
import { listReminders, type Reminder } from "../../../platform/neo-api/src/neo-core/reminders";
import { getPublicPersonalItem, eligibleOwner } from "../../../platform/neo-api/src/commerce/personal-items";
import { propertyActivityChoices, propertyWatchIdentity } from "./property-watch";
import { listDemandRequests } from "../../../platform/neo-api/src/neo-core/demand-requests";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { canonicalEntryFromVerifiedRoute, canonicalParticipantPhoneKeyOf, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import { getNotificationPermission, getNotificationPreferences } from "../../../platform/neo-api/src/shared/notifications/preferences";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

// Whole messages only, so a sentence that merely mentions activity stays with its own workflow.
const INTENT = /^(?:what are you (?:(?:currently )?doing|working on|tracking|monitoring) for me|what are you monitoring|show me everything i['’]m tracking|(?:show )?my activity)[\s?.!]*$/i;

// Static read-only destinations. A tap carries no participant, record or mutation authority.
const times = { id: "activity:times", title: "Reminder times" };
const searches = { id: "activity:homes", title: "Home search details" };
const budgets = { id: "activity:budgets", title: "Request budgets" };
const back = { id: "activity:back", title: "Back to activity" };

function destination(event: WhatsAppInboundWebhookEvent) {
  if (event.forwarded) return;
  const body = event.body?.trim();
  return [times, searches, budgets, back].find(choice => event.messageType === "interactive"
    ? body === choice.id : event.messageType === "text" && body?.toLowerCase() === choice.title.toLowerCase());
}

export function activityIntent(event: WhatsAppInboundWebhookEvent, navigation = false): boolean {
  return (event.messageType === "text" && !event.forwarded && INTENT.test(event.body?.trim() ?? ""))
    || (navigation && Boolean(destination(event)));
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

function homeSearchActivityStatus(status: string, alertsOn: boolean, isSaved: boolean) {
  if (status === "paused") return "paused";
  if (status === "active" && alertsOn) return "monitoring active";
  return status === "active" || isSaved ? "saved search, no active alerts" : "not finished";
}

export async function readHomeSearchActivity(tx: AppDatabase, input: {
  userId: string; now: string; homesTenantId?: string; tenantId: string; routeId: string;
  phone: string | undefined; mappedOnly?: boolean; limit?: number;
}) {
  const { userId, now, homesTenantId, routeId, phone } = input;
  const rows = await tx.query<{
    id: string; version: number; step: string | null; apartment_type: string | null; area_label: string | null;
    status: string; notification_consent: boolean; app_alerts_off: boolean; max_rent_minor_units: string | null;
    max_rent_period: string | null; fee_treatment: string | null; updated_at: string;
  }>(
    `SELECT s.id, s.version, s.commerce_watch_step AS step, s.apartment_type, s.area_label, s.status, s.updated_at,
       s.notification_consent, s.max_rent_minor_units, s.max_rent_period, s.fee_treatment,
       EXISTS (SELECT 1 FROM homes_mobile_notification_preferences mp
         WHERE mp.tenant_id=s.tenant_id AND mp.participant_id=s.participant_id AND mp.kind='match_alert' AND NOT mp.enabled) AS app_alerts_off
     FROM homes_search_subscriptions s JOIN homes_participants p ON p.id=s.participant_id AND p.tenant_id=s.tenant_id
     WHERE s.status IN ('draft','active','paused') AND (s.expires_at IS NULL OR s.expires_at>$2)
       AND ((s.commerce_watch_step IS NULL AND p.user_id=$1 AND (NOT $7 OR s.tenant_id=$3))
         OR (s.commerce_watch_step IS NOT NULL AND s.tenant_id=$3 AND s.source_route_id=$4
           AND s.conversation_identity=$5 AND p.canonical_phone=$6 AND (p.user_id IS NULL OR p.user_id=$1)))
     ORDER BY s.updated_at DESC, s.id DESC LIMIT $8`,
    [userId, now, homesTenantId ?? null, routeId, propertyWatchIdentity(input, userId), phone ?? null,
      input.mappedOnly ?? false, input.limit ?? null],
  );
  let alertsPaused = false;
  if (rows.some(row => row.status === "active" && row.notification_consent)) {
    const prefs = await getNotificationPreferences(tx, userId);
    const permission = await getNotificationPermission(tx, userId, "purpose", "apartment_match_alerts");
    alertsPaused = prefs.optedOut || prefs.marketingOptedOut || permission?.granted === false
      || [prefs.pausedUntil, permission?.pausedUntil].some(until => Boolean(until && Date.parse(until) > Date.parse(now)));
  }
  return rows.map(row => ({ ...row, activityStatus: homeSearchActivityStatus(row.status,
    row.notification_consent && !alertsPaused && (Boolean(row.step) || !row.app_alerts_off), Boolean(row.step)) }));
}

export function reminderActivityStatus(reminder: Pick<Reminder, "state" | "lastSend">) {
  if (reminder.state === "scheduled") {
    if (reminder.lastSend === "delivered") return "scheduled, last reminder delivered";
    if (reminder.lastSend === "unconfirmed" || reminder.lastSend === "sent") return "scheduled, last delivery unconfirmed";
    return "scheduled";
  }
  if (reminder.state === "sent" || reminder.state === "unconfirmed") return "delivery unconfirmed";
  return reminder.state === "unable" ? "could not send" : reminder.state;
}

/** Read-only. Every line comes from a stored record the sender owns or takes part in. */
export async function activityReply(...args: Parameters<typeof activityView>): Promise<string> {
  return (await activityView(...args)).body;
}

export async function activityView(tx: AppDatabase, event: WhatsAppInboundWebhookEvent, userId: string, now: string, remindersEnabled = false, homesBrowseTenantId?: string): Promise<PrivateReply> {
  const selected = destination(event);
  const route = event.channelRoute;
  if (!activityIntent(event, remindersEnabled) || !route?.enabled || route.domain !== "commerce" || route.channel !== "whatsapp") return { body: unavailable };
  const context = canonicalEntryFromVerifiedRoute(route, event.fromPhoneNumber, event.eventId);
  if (!context || !await tx.queryOne(`SELECT 1 FROM users u WHERE u.id=$1 AND u.phone_number=$2 AND ${eligibleOwner}`,
    [userId, canonicalParticipantPhoneKeyOf(event.fromPhoneNumber)]) ||
    (await resolveCanonicalParticipant(tx, context, { existingOnly: true }))?.userId !== userId) return { body: unavailable };

  const requests = (await listDemandRequests(tx, userId, Date.parse(now))).flatMap(request => {
    const { product, variant, storageGb, size, notify, priceCeiling } = request.requirements;
    const status = request.state === "draft" ? "waiting for your confirmation"
      : request.state === "paused" ? "paused"
      : request.state !== "active" ? undefined
      : notify === "each_match" ? "saved, you chose an alert for each match"
      : notify === "daily_digest" ? "saved, you chose a daily summary"
      : "saved, alerts off";
    const what = [product, variant, storageGb && `${storageGb}GB`, size && `size ${size}`].filter(Boolean).join(" ");
    const budget = selected !== budgets ? "" : priceCeiling
      ? ` · ${priceCeiling.boundary === "below" ? "below" : "at most"} ${formatNaira(priceCeiling.amountMinor)}`
      : priceCeiling === null ? " · no price limit" : " · price not set";
    return status ? [`${clean(what, "Unnamed item")}: ${status}${budget}`] : [];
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
  let homeActions: PrivateReply["choices"] = [];
  const homesListings: string[] = [];
  // A Commerce rental draft can precede the Homes account link. Only its bound conversation may see it.
  for (const search of await readHomeSearchActivity(tx, {
    userId, now, homesTenantId: homesBrowseTenantId, tenantId: route.tenantId, routeId: route.routeId,
    phone: canonicalParticipantPhoneKeyOf(event.fromPhoneNumber),
  })) {
    if (selected === searches && search.area_label && search.apartment_type && search.max_rent_minor_units)
      homeActions = propertyActivityChoices(search);
    const limit = selected === searches && search.max_rent_minor_units && search.max_rent_period
      ? ` · ${search.max_rent_period} limit ${formatNaira(Number(search.max_rent_minor_units))}${search.fee_treatment === "rent_only" ? " (rent only)" : ""}`
      : "";
    homesSearches.push(`${clean([search.apartment_type, search.area_label].filter(Boolean).join(", "), "Home search")}: ${search.activityStatus}${limit}`);
  }
  const homes = await tx.queryOne<{ id: string; tenant_id: string }>(
    "SELECT id, tenant_id FROM homes_participants WHERE user_id=$1", [userId]);
  if (homes) {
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
      .map(r => selected === times ? describeReminder({ ...r, text: clean(r.text, "Reminder") }, now, r.zone)
        : clean(r.text, "Reminder") + " · " + reminderActivityStatus(r))
    : [];
  const categories = [
    { choice: times, lines: reminders },
    { choice: searches, lines: homesSearches },
    { choice: budgets, lines: requests },
  ];
  const detail = categories.find(category => category.choice === selected);
  if (detail) return {
    body: section(detail.choice.title, detail.lines) ?? "There’s nothing in this section right now.",
    choices: selected === searches && homesSearches.length === 1 ? [back, ...homeActions] : [back],
  };
  const sections = [
    section("Reminders", reminders),
    section("Saved requests", requests),
    section("Your personal listings", listings),
    section("Home searches", homesSearches),
    section("Your home listings", homesListings),
    conversations.length ? `Offer conversations: ${conversations.join(", ")}.` : undefined,
  ].filter(Boolean);
  const body = sections.length
    ? ["Here’s what I have for you right now.", ...sections, notCovered].join("\n\n")
    : `I don’t see an active saved request, personal listing, home search, home listing or offer conversation for you. ${notCovered}`;
  return { body, choices: remindersEnabled ? categories.filter(c => c.lines.length).map(c => c.choice) : [] };
}
