/**
 * Personal item delivery in chat (#967). Deterministic: no model or provider. Chat never takes an address,
 * books or calls a courier. It reports a test booking and records a cancellation request.
 * The caller resolves the participant, handles STOP, support, safety and inbound deduplication first, and
 * runs `itemDeliveryReply` in its own transaction.
 */
import {
  cancelTestBooking, listDeliveryBookings, viewDeliveryBooking, TEST_BOOKING_NOTICE,
} from "../../../platform/neo-api/src/commerce/personal-delivery-booking";
import { eligibleOwner, getPublicPersonalItem } from "../../../platform/neo-api/src/commerce/personal-items";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

const CONTROL = /^delivery:(status|cancel):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
// Narrow on purpose: "delivery status" and "cancel delivery" alone belong to shop orders.
const ASK = /^\s*can\s+(?:you|neo)\s+deliver\s+(?:it|this|the\s+item)(?:\s+to\s+(?:me|my\s+[a-z ]{1,30}))?\s*[.!?]*$/i;
const STATUS = /^\s*(?:check\s+)?(?:my\s+)?test\s+delivery(?:\s+status)?\s*[.!?]*$/i;
const CANCEL = /^\s*cancel\s+(?:my\s+|the\s+)?test\s+delivery\s*[.!?]*$/i;

// A control counts only as a tap on an interactive message. Typed, quoted or forwarded IDs do nothing.
function tap(event: WhatsAppInboundWebhookEvent) {
  if (event.messageType !== "interactive" || event.forwarded) return null;
  return CONTROL.exec(event.body ?? "");
}

export function itemDeliveryIntent(event: WhatsAppInboundWebhookEvent): boolean {
  if (event.forwarded) return false;
  if (tap(event)) return true;
  const body = event.body ?? "";
  return event.messageType === "text" && (ASK.test(body) || STATUS.test(body) || CANCEL.test(body));
}

// The page address for the buyer's one agreed conversation. Chat quotes, approves and books nothing.
async function offer(db: AppDatabase, actor: { tenantId: string; userId: string }, deliveryUrl: string) {
  const agreed = await db.query<{ id: string }>(`SELECT id FROM item_interests WHERE tenant_id=$1 AND buyer_id=$2
    AND state='accepted' AND expires_at>clock_timestamp() ORDER BY created_at DESC LIMIT 2`, [actor.tenantId, actor.userId]);
  if (agreed.length !== 1) {
    const page = new URL("/interest", deliveryUrl).href;
    return agreed.length
      ? `You have more than one agreed item. Open the conversation you mean here: ${page}\nNo courier has been booked.`
      : `Delivery can be arranged after you and the owner both agree. Your conversations: ${page}\nNo courier has been booked.`;
  }
  const page = new URL(`/interest/delivery?conversation=${agreed[0].id}`, deliveryUrl).href;
  return `Arrange a test delivery on this private page: ${page}\nSign in there first if asked. Each of you enters your own address there, not in chat.\n${TEST_BOOKING_NOTICE}`;
}

const NOT_AVAILABLE = "Delivery is not available for this conversation.";

// Only navigate. The signed-in conversation checks access again before showing the simulation.
async function stagingQuote(db: AppDatabase, actor: { tenantId: string; userId: string }, origin?: string) {
  if (!origin || !URL.canParse(origin)) return NOT_AVAILABLE;
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== "https:") return NOT_AVAILABLE;
  const inbox = origin + "/interest";
  const notice = "Simulation only. No payment, booking or dispatch. Keep addresses out of chat.";
  const rows = await db.query<{ id: string; reference: string; listing_version: number; priced: boolean }>(`
    SELECT i.id, i.reference, i.listing_version, p.amount_kobo IS NOT NULL AS priced
    FROM item_interests i JOIN item_proposals p ON p.exchange_id=i.id AND p.revision=i.revision
    JOIN personal_web_submissions s ON s.reference=i.reference AND s.tenant_id=i.tenant_id AND s.user_id=i.owner_id
    JOIN neo_personal_items item ON item.reference=i.reference AND item.participant_id=i.owner_id
      AND item.version=i.listing_version AND item.state='published' AND item.expires_at>clock_timestamp()
    WHERE i.tenant_id=$1 AND $2 IN (i.buyer_id,i.owner_id) AND i.state='accepted' AND i.expires_at>clock_timestamp()
      AND (SELECT count(*) FROM users u WHERE u.id IN (i.buyer_id,i.owner_id) AND ${eligibleOwner})=2
      AND NOT EXISTS (SELECT 1 FROM item_blocks b WHERE b.tenant_id=i.tenant_id
        AND ((b.blocker_id=i.buyer_id AND b.blocked_id=i.owner_id) OR (b.blocker_id=i.owner_id AND b.blocked_id=i.buyer_id)))
    LIMIT 2`, [actor.tenantId, actor.userId]);
  if (rows.length > 1) return `Which conversation do you mean? Choose one at ${inbox}\n${notice}`;
  const row = rows[0];
  const item = row?.priced && await getPublicPersonalItem(db, row.reference, row.listing_version);
  if (!item || item.fulfilment === "pickup") {
    return `A simulated quote needs an accepted price and an item available for delivery. Check your conversations at ${inbox}\n${notice}`;
  }
  return `Open your private conversation and choose “Simulate delivery quote”:\n${inbox}?conversation=${encodeURIComponent(row.id)}\n`
    + `If needed, sign in at ${inbox} first.\n${notice}`;
}

async function participant(db: AppDatabase, event: WhatsAppInboundWebhookEvent, userId: string) {
  const route = event.channelRoute;
  if (route && (!route.enabled || route.channel !== "whatsapp" || route.domain !== "commerce")) return;
  const user = await db.queryOne(`SELECT 1 FROM users WHERE id=$1 AND identity_state='active'
    AND canonical_participant_phone_key(phone_number)=canonical_participant_phone_key($2)`, [userId, event.fromPhoneNumber]);
  return user ? { tenantId: route?.tenantId ?? "neo", userId } : undefined;
}

type Booking = Awaited<ReturnType<typeof viewDeliveryBooking>>;
const live = (booking: Booking) => booking.state === "pending"
  || (booking.state === "booked" && ["booked", "pickup_scheduled"].includes(booking.trackingStatus!));

function describe(booking: Booking): string {
  const text = {
    pending: "Your test delivery is confirmed and waiting to be booked.",
    started: "We are checking your test booking.",
    unknown: "We do not yet know whether the test booking went through. We are checking and will not book it twice.",
    not_booked: "The test delivery was not booked.",
    cancel_requested: "Cancellation is requested but not yet confirmed.",
    cancelled: "The test delivery is cancelled.",
    booked: `Test delivery status: ${(booking.trackingStatus ?? "booked").replaceAll("_", " ")}.`,
  }[booking.state];
  const fee = `₦${(booking.feeKobo / 100).toLocaleString("en-NG")}`;
  return `${text}\nDelivery fee ${fee}, paid by the ${booking.payer}.\n${TEST_BOOKING_NOTICE}`;
}

function buttons(booking: Booking) {
  return [{ id: `delivery:status:${booking.reference}`, title: "Delivery status" },
    ...(live(booking) ? [{ id: `delivery:cancel:${booking.reference}`, title: "Cancel test delivery" }] : [])];
}

export type ItemDeliveryTurn = { replyText: string; controls: { id: string; title: string }[] };

/**
 * One turn from one read: the buttons always belong to the booking the text describes, or there are none.
 */
export async function itemDeliveryTurn(db: AppDatabase, event: WhatsAppInboundWebhookEvent, userId: string,
  now: string, options: { deliveryUrl?: string; stagingOrigin?: string } = {}): Promise<ItemDeliveryTurn> {
  void now;
  const only = (replyText: string): ItemDeliveryTurn => ({ replyText, controls: [] });
  const about = (booking: Booking, more = ""): ItemDeliveryTurn =>
    ({ replyText: describe(booking) + more, controls: buttons(booking) });
  const actor = itemDeliveryIntent(event) ? await participant(db, event, userId) : undefined;
  if (!actor) return only(NOT_AVAILABLE);
  if (event.channelRoute?.environment === "staging") {
    return only(ASK.test(event.body ?? "") ? await stagingQuote(db, actor, options.stagingOrigin) : NOT_AVAILABLE);
  }
  const control = tap(event);
  if (control) {
    const [, action, reference] = control;
    try {
      // No courier here: an accepted booking is only marked for cancellation, never called inside this transaction.
      return about(action === "cancel"
        ? await cancelTestBooking(db, {}, actor, reference)
        : await viewDeliveryBooking(db, actor, reference));
    } catch (error) {
      if (error instanceof Error && /still checking|already collected|not available/.test(error.message)) return only(error.message);
      throw error;
    }
  }
  if (ASK.test(event.body ?? "")) {
    if (options.deliveryUrl) return only(await offer(db, actor, options.deliveryUrl));
    return only("I can't arrange delivery from chat yet, and no courier has been booked. Keep the address private until you "
      + "and the other person have both agreed to connect.");
  }
  const [booking] = await listDeliveryBookings(db, actor, 1);
  if (!booking) return only("You have no test delivery booking.");
  if (!CANCEL.test(event.body ?? "")) return about(booking);
  return about(booking, live(booking) ? "\nTap Cancel test delivery to confirm." : "\nIt can no longer be cancelled here.");
}

export async function itemDeliveryReply(db: AppDatabase, event: WhatsAppInboundWebhookEvent, userId: string,
  now: string): Promise<string> {
  return (await itemDeliveryTurn(db, event, userId, now)).replyText;
}
