import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { canonicalEntryFromVerifiedRoute, canonicalParticipantPhoneKeyOf, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { eligibleOwner } from "../../../platform/neo-api/src/commerce/personal-items";

// Issued by the composition serving /interest. An app URL alone does not establish availability.
export type InterestDestination = { origin: string; tenantId: string; routeId: string };

function intent(event: WhatsAppInboundWebhookEvent) {
  if (event.messageType !== "text" || event.forwarded) return;
  const body = event.body?.trim() ?? "";
  const match = /^(.*?)(?:\s+(https?:\/\/\S+))?$/i.exec(body);
  if (!match) return;
  const text = match[1].trim().replace(/[?.!]$/, "").toLowerCase();
  const link = match[2];
  if (/^(?:ask to connect|connect (?:me )?(?:to|with) (?:the )?(?:owner|seller)|i(?:'m| am) interested in this item)$/.test(text)) return { action: "connect", link };
  if (text === "how much be the last price" || /^(?:can (?:the )?(?:owner|seller) accept|(?:can i |i want to )?(?:make an offer|offer))(?: (?:of |for )?(?:₦|ngn ?)?[\d,.]+[km]?)?$/.test(text)) return { action: "offer", link };
  if (link) return;
  if (/^(?:make a )?counter[ -]?offer(?: (?:₦|ngn ?)?[\d,.]+[km]?)?$/.test(text)) return { action: "counter" };
  if (/^(?:show )?(?:my offers|my item conversations)$/.test(text)) return { action: "inbox" };
  if (/^(?:accept|decline|withdraw) (?:the |my |this )?offer$/.test(text)) return { action: text.split(" ")[0] };
  if (/^(?:withdraw|revoke) (?:my )?(?:permission|contact access|contact permission)$/.test(text)) return { action: "revoke" };
  if (/^share (?:my )?contact details$/.test(text)) return { action: "share" };
  if (/^(?:block|report) (?:this |the )?(?:owner|buyer|seller|person)$/.test(text) || text === "report this listing") return { action: text.split(" ")[0] };
}

export function itemInterestIntent(event: WhatsAppInboundWebhookEvent): boolean {
  return Boolean(intent(event));
}

const unavailable = "Private item review is unavailable here. Nothing was sent or changed.";

// WhatsApp only navigates. Sign-in, eligibility, offer review and all decisions stay on the private page.
export async function itemInterestReply(db: AppDatabase, event: WhatsAppInboundWebhookEvent, userId: string,
  _now: string, site?: InterestDestination): Promise<string> {
  const request = intent(event);
  const route = event.channelRoute;
  if (!request || !site || !route?.enabled || route.domain !== "commerce" || route.channel !== "whatsapp"
    || route.tenantId !== site.tenantId || route.routeId !== site.routeId || !URL.canParse(site.origin)) return unavailable;
  const url = new URL(site.origin);
  const local = ["test", "local"].includes(route.environment) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.origin !== site.origin || !(local ? ["http:", "https:"].includes(url.protocol)
    : route.environment === "staging" && url.protocol === "https:")) return unavailable;
  const context = canonicalEntryFromVerifiedRoute(route, event.fromPhoneNumber, event.eventId);
  if (!context || !await db.queryOne(`SELECT 1 FROM users u WHERE u.id=$1 AND u.phone_number=$2 AND ${eligibleOwner}`,
    [userId, canonicalParticipantPhoneKeyOf(event.fromPhoneNumber)]) || (await resolveCanonicalParticipant(db, context))?.userId !== userId) return unavailable;

  const inbox = site.origin + "/interest";
  if (request.action === "offer" || request.action === "connect") {
    const step = request.action === "offer" ? "Choose Make an offer if available, enter your price and review it" : "Choose Ask to connect and review your request";
    const target = request.link?.startsWith(site.origin + "/") && /^\/i\/([a-f0-9]{32})\/v\/([1-9]\d{0,8})$/.exec(request.link.slice(site.origin.length));
    const start = target ? "Sign in for this listing: " + inbox + "?alias=" + target[1] + "&version=" + target[2]
      : "Open the listing and tap Ask to connect, or repeat your request with the Neo listing link.";
    return start + "\n" + step + " in private. Nothing has been sent to the owner.";
  }
  const steps: Record<string, string> = {
    inbox: "Open the conversation to review the latest proposal.",
    counter: "If it’s your turn and offers are allowed, choose Counteroffer and review the new price.",
    accept: "Choose Agree to discuss. This does not place an order, take payment or share contacts.",
    decline: "Choose Decline and confirm.",
    withdraw: "Choose Outcome and safety, then End conversation and confirm.",
    revoke: "Choose Revoke contact access and confirm. This cannot erase details already seen.",
    share: "If available, verify your contact separately. Both people must approve before either contact is shown.",
    block: "Choose Outcome and safety, then Block this person and confirm.",
    report: "Choose Outcome and safety, then Report privately and select a reason.",
  };
  return "Sign in and select the right private conversation: " + inbox + "\n" + steps[request.action] + " Nothing changed in chat.";
}
