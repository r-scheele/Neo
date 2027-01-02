import type { ChatMetadata } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

// The whole message has to be one of these requests, and every word of it has to be listed here. No listed word can turn the photo down, so a
// refusal, a link, another named thing or a second thought gives no photo, however it is put. An item that is not listed gives none either:
// that only means the person sends the photo again, while a wrong guess uses a photo they may have taken back.
const ITEMS = ("one ones item thing something anything stuff product shoe sneaker trainer boot sandal slipper loafer heel sock bag handbag backpack purse wallet belt box suitcase luggage "
  + "dress gown skirt blouse top shirt t-shirt tshirt polo hoodie jacket coat suit blazer sweater cardigan trouser pant jean short legging jumpsuit kaftan agbada senator fabric material cloth clothe outfit wear cap hat scarf tie glove "
  + "watch ring necklace bracelet earring chain jewelry jewellery glasses sunglasses wig perfume cream lipstick makeup "
  + "phone iphone samsung tablet ipad laptop computer monitor keyboard mouse printer charger cable earphone headphone earbud headset airpod speaker camera tv television console controller case cover pouch "
  + "fridge freezer cooker oven microwave blender kettle iron fan generator inverter battery bulb lamp light torch toaster mixer heater washer "
  + "chair table sofa couch bed mattress pillow bedsheet sheet duvet blanket curtain rug carpet wardrobe shelf cupboard desk stool mirror clock vase frame "
  + "pot pan plate cup mug bottle flask spoon knife tray bowl basket bucket toy doll ball book pen bicycle bike helmet tyre").split(" ");
const DESCRIBES = ("the this that these those a an some any more other another pair pairs of "
  + "black white red blue green yellow brown grey gray pink purple orange gold silver cream beige navy nude big small large medium long short new used original cheap cheaper affordable nice good quality "
  + "men mens men's men’s women womens women's women’s man woman male female ladies boy boys girl girls kid kids baby leather cotton denim suede ankara lace native running track tennis basketball canvas hair kitchen "
  + "sport sports football gym office school wedding party dinner hand wrist sun standing rechargeable wireless bluetooth smart electric gas wooden plastic glass metal").split(" ");
const ITEM = `(?:${ITEMS.join("|")})(?:e?s)?`;
const NAMED = `(?:(?:${[...new Set([...DESCRIBES, ...ITEMS.flatMap(item => [item, `${item}s`])])].join("|")})\\s+)*${ITEM}`;
const REQUEST = new RegExp([
  String.raw`^\s*(?:(?:please|pls|abeg|kindly|ok|okay|hi|hello|can you|could you|help me|help)[\s,]+)*`,
  String.raw`(?:(?:find|search(?: for)?|look(?:ing)? for|i(?:['’]m| am) looking for|check(?: for)?|show|get|buy|order|i (?:want|need)(?: to (?:buy|order))?)\s+)?`,
  String.raw`(?:(?:me|us)\s+)?(?:`,
  // “shoes like this”, “something similar to these”; not “I like this”.
  String.raw`(?:${NAMED}\s+)?(?:like|similar to|same (?:as|like))\s+(?:this|these|that|those|dis)(?:\s+ones?)?`,
  String.raw`|(?:this|these|dis)\s+(?:kind|type)(?:\s+of)?(?:\s+${NAMED})?`,
  String.raw`|${NAMED}\s+(?:in|from|on)\s+(?:the|my|this|that)\s+(?:photo|picture|pic|image)`,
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

/** This customer's own photo on this number, while it is still recent. */
export function recentPhoto(
  pending: ChatMetadata["pendingItemPhoto"],
  scope: { userId: string; tenantId: string; routeId: string },
  now: string,
): string | undefined {
  return pending && pending.userId === scope.userId && pending.tenantId === scope.tenantId && pending.routeId === scope.routeId
    && pending.expiresAt > Date.parse(now) ? pending.mediaId : undefined;
}

/**
 * Whether a typed message is about that photo: the whole message is one short request for it. Anything else, a refusal included, is not.
 * The caller downloads the photo again; nothing is copied or stored here.
 */
export function asksAboutPhoto(event: Pick<WhatsAppInboundWebhookEvent, "messageType" | "body" | "forwarded">): boolean {
  return event.messageType === "text" && !event.forwarded && pointsAtPhoto(event.body ?? "");
}
