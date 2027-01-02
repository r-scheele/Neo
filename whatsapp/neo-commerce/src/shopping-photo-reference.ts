import type { ChatMetadata } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

// The whole message has to be one of these requests, so that a refusal, a link, another named thing or a second
// thought anywhere in it gives no photo. A missed reference only means Neo asks; a wrong one shows the wrong picture.
const REQUEST = new RegExp([
  String.raw`^\s*(?:(?:please|pls|abeg|kindly|ok|okay|hi|hello|can you|could you|help me|help)[\s,]+)*`,
  String.raw`(?:(?:find|search(?: for)?|look(?:ing)? for|i(?:['’]m| am) looking for|check(?: for)?|show|get|buy|order|i (?:want|need)(?: to (?:buy|order))?)\s+)?`,
  String.raw`(?:(?:me|us)\s+)?(?:`,
  // “shoes like this”, “something similar to these”; not “I like this”.
  String.raw`(?:[\p{L}-]+\s+){0,3}?(?:(?<!\b(?:i|we|would)\s)like|similar to|same (?:as|like))\s+(?:this|these|that|those|dis)(?:\s+ones?)?`,
  String.raw`|(?:this|these|dis)\s+(?:kind|type)(?:\s+of)?(?:\s+[\p{L}-]+){0,2}?`,
  String.raw`|(?:[\p{L}-]+\s+){0,2}?(?:in|from|on)\s+(?:the|my|this|that)\s+(?:photo|picture|pic|image)`,
  String.raw`|(?:how much (?:is|are|be|for)|(?:the )?price of)\s+(?:this|these|dis)(?:\s+ones?)?`,
  // “Similar” with nothing named: “a Dell XPS or similar” and “similar jobs” are about something else.
  String.raw`|(?:(?:something|some|any)\s+)?similar(?:\s+(?:ones?|items?|things?|options?))?`,
  String.raw`)`,
  String.raw`(?:\s+(?:on|from|at)\s+(?:jumia|konga|jiji|temu|aliexpress|amazon|shein))?`,
  String.raw`(?:\s+(?:under|below|for less than)\s*(?:₦|N)?\s*\d[\d,.]*k?)?`,
  String.raw`(?:[\s,]+(?:please|pls|plz|abeg))*\s*[?.!]*\s*$`,
].join(""), "iu");
const SHOPPING = /\b(?:find|search|looking for|check for|buy|order|show me|get me|price|how much|jumia|konga|jiji|temu|aliexpress|amazon|shein)\b|\b(?:want|need)\s+(?:the one|this|these|that|those|something)\b/i;
const NOT_SHOPPING = /\b(?:sell|selling|sale|don['’]?t|not|no|without|stop|cancel|ignore|instead)\b/i;

/** The words ask to shop for something the person is showing. */
export const pointsAtPhoto = (body: string) => REQUEST.test(body) && SHOPPING.test(body) && !NOT_SHOPPING.test(body);

/**
 * The media id of the photo a typed request points at, when it is this customer's own, on this number, and still
 * recent. The caller downloads it again; nothing is copied or stored here.
 */
export function referencedPhoto(
  event: Pick<WhatsAppInboundWebhookEvent, "messageType" | "body" | "forwarded">,
  pending: ChatMetadata["pendingItemPhoto"],
  scope: { userId: string; tenantId: string; routeId: string },
  now: string,
): string | undefined {
  if (!pending || event.messageType !== "text" || event.forwarded) return undefined;
  if (pending.userId !== scope.userId || pending.tenantId !== scope.tenantId || pending.routeId !== scope.routeId
    || !(pending.expiresAt > Date.parse(now))) return undefined;
  return pointsAtPhoto(event.body ?? "") ? pending.mediaId : undefined;
}
