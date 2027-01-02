import { createHash } from "node:crypto";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import { pointsAtPhoto } from "./shopping-photo-reference";

/**
 * "Add it to my cart" about another shop's item. Neo has no cart at any other shop, so the reply says
 * so, keeps what the person asked for, and hands the last step back to them. The same goes for watching
 * a price there: Neo cannot, and says nothing is tracked. Read-only.
 */

export type OutsideShopReply = {
  body: string; choices?: { id: string; title: string; description?: string }[]; button?: string;
  /** The search being continued points at the person's photo. A reply about anything else leaves this unset. */
  photoLinked?: boolean;
};

const SHOPS: Record<string, string> = { jumia: "Jumia", konga: "Konga", jiji: "Jiji", temu: "Temu", aliexpress: "AliExpress", amazon: "Amazon", shein: "SHEIN" };
const SHOP = new RegExp(`\\b(${Object.keys(SHOPS).join("|")})\\b`, "i");
// The verb must open a sentence or clause, after politeness only: “what did I add to my cart?” is a question.
const CART_REQUEST = /(?:^|[.!;,]\s*|\b(?:and|then)\s+)(?:(?:please|pls|plz|abeg|kindly|ok(?:ay)?|yes|oya|now|also|just|can you|could you|would you|will you|help me|great|so|alright|all right|sure|fine|cool|nice|good|then|hi|hello|i want(?: you)? to|i(?:'|’)?d (?:like|love)(?: you)? to|i would (?:like|love)(?: you)? to)[\s,]+)*(?:add|put)\b(?!\s+together\b)[^.?!]{0,60}\b(?:cart|basket)\b/i;
// Asking to be told about a price later. A search that also mentions one is still a search, so it must open the message.
const POLITE = String.raw`(?:(?:please|pls|plz|abeg|kindly|ok(?:ay)?|yes|oya|now|also|just|can you|could you|would you|will you|help me|great|so|alright|all right|sure|fine|cool|nice|good|then|hi|hello|i want(?: you)? to|i(?:'|’)?d (?:like|love)(?: you)? to|i would (?:like|love)(?: you)? to)[\s,]+)*`;
const WATCH = String.raw`(?:(?:track|watch|monitor|follow)\b[^.?!]{0,60}?\bprices?\b|(?:tell|alert|notify|message|ping|let)\b[^.?!]{0,60}?(?:\bprices?\b[^.?!]{0,30}?\b(?:drops?|falls?|reduces?d?|changes?|goe?s? (?:down|under|below)|(?:is|gets?) (?:under|below))\b|\b(?:gets?|is|becomes?) cheaper\b|\bgoe?s? on sale\b))`;
const WATCH_REQUEST = new RegExp(String.raw`^\s*${POLITE}${WATCH}`, "i");
const ALSO_WATCH = new RegExp(String.raw`(?:[.!;,]\s*|\b(?:and|then|also)\s+)${POLITE}${WATCH}`, "i");
const WATCH_WORDS = new Set(("track watch monitor follow price prices drop drops fall falls reduce reduces reduced change changes go goe goes down "
  + "get gets is become becomes sale tell alert notify message ping let know if when on under below cheaper keep also later fee fees cost costs charge charges including include").split(" "));
const QUESTION = /^\s*(?:(?:ok(?:ay)?|so|and|but|please|abeg)[\s,]+)*(?:did|do|does|why|what|how|when|where|who|have|has|had|is|are|was|were)\b/i;
// “it” or “them” points back at the searched item only when the new word describes it: a colour, size or fit.
const REFERS_BACK = /\b(?:it|its|them|they|that one|this one|the one|ones)\b/i;
const DESCRIBES = new Set(("white black blue red green brown grey gray pink yellow purple orange navy beige gold silver colour color "
  + "big bigger small smaller large medium wide narrow fit loose long half").split(" "));
const CART_OBJECT = /\b(?:add|put)\b([^.?!]{0,60}?)\b(?:to|in|into|inside)\b[^.?!]{0,20}\b(?:cart|basket)\b/i;
// Words that name no item, so a message made only of these is still about the current search.
const FILLER = new Set(("a an the my your this that these those it its them they one ones two three four five six seven eight nine ten pair pairs of for to in on into inside and or "
  + "please pls abeg kindly ok okay yes yeah thanks thank you nice cool great good now also just same add put cart basket size under below less than not more at most max maximum "
  + "quantity qty budget is are do does have has any some which what how much price cheapest cheaper available show me i want like can could would help find search look looking get buy need with from "
  + "jumia konga jiji temu aliexpress amazon shein naira ngn am dey wan make "
  // Delivery and chat words: they name no item.
  + "delivery deliver shipping arrive long take time day today tomorrow send original authentic fake quality warranty return refund pay payment link "
  + "when where why will so then hi hello hmm alright sir ma bro boss dear").split(" "));
const REFUSAL = /\b(?:don'?t|don’t|do not|never)\b[^.?!]{0,20}\b(?:add|put)\b/i;
const QUANTITIES = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const NUMBER = `(\\d{1,2}|${QUANTITIES.join("|")})`;
// Up to ten, so a shoe size is never read as a count.
const FEW = `(10|[1-9]|${QUANTITIES.join("|")})`;
// “add two”, “quantity 2”, “two pairs”, “add it x2” or “cart, two please”. “Poco X6” and “black one please” are not counts.
const QUANTITY = new RegExp(`\\b(?:(?:add|put)\\s+(?:the\\s+)?${NUMBER}|(?:quantity|qty)(?:\\s+of)?[\\s:]*${NUMBER}|${NUMBER}\\s+pairs?|(?:add|put)\\s+(?:it|them|this|that)\\s+x\\s*${NUMBER}|(?:cart|basket)[\\s,]+(?:x\\s*${NUMBER}|${FEW}[\\s,]+please))\\b`, "i");
// A message that is only a quantity, answering Neo's cart reply.
const QUANTITY_ONLY = new RegExp(`^\\s*(?:x\\s*${NUMBER}|${NUMBER}\\s*x|${FEW}(?:\\s+(?:pairs?|of (?:them|it|those)))?[\\s,]+(?:please|pls|plz|abeg)|make (?:it|that) ${NUMBER})\\s*[.!]?\\s*$`, "i");
const CART_REPLY = /^(?:(?:Size [\d.]+|Item \d+) noted\. )?I can’t add items to /;
// “The black sneakers?”, “those ones”: naming again what is being talked about, after Neo's cart reply.
const REFERENCE = /^\s*(?:(?:i mean|no|yes|sorry)[\s,]+)?(?:the|that|those|these)(?:\s+[\p{L}\d-]+){1,5}\s*[?.!]*\s*$/iu;
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const ORDINAL = new RegExp(`^\\s*(?:(?:i (?:mean|want)|no|yes)[\\s,]+)?(?:the\\s+)?(${ORDINALS.join("|")}|last)(?:\\s+one)?(?:[\\s,]+(?:please|pls|plz|abeg))?\\s*[?.!]*\\s*$`, "i");
const FOOTWEAR = /\b(?:shoes?|sneakers?|trainers?|boots?|sandals?|loafers?|slippers?|heels?)\b/i;
const PRICE_LIMIT = /\b(?:under|below|less than|not more than|at most|max(?:imum)?|budget(?: is| of)?)\s*(?:₦|ngn\s*|n)?\d[\d,.]*\s*k?\b/i;
const SIZE_GIVEN = /\bsize\s*(\d{2}(?:\.5)?)\b/i;
// “size 43”, “size 43 please” or “43 please”; only an answer while Neo's size question is open.
const TYPED_SIZE = /^\s*(?:size\s*(\d{2}(?:\.5)?)(?:[\s,]+(?:please|pls|plz|abeg))?|(3[89]|4[0-5])[\s,]+(?:please|pls|plz|abeg))\s*[.!]?\s*$/i;
const typedSize = (text: string) => { const match = TYPED_SIZE.exec(text); return match?.[1] ?? match?.[2]; };
const SIZES = ["38", "39", "40", "41", "42", "43", "44", "45"];
const ID = "shop:size:";
const ITEM_ID = "shop:item:";
const SIZE_PROMPT = /Which size do you wear\? Choose below|^Size [\d.]+ noted\. I can’t add items/;
const HISTORY_MS = 24 * 60 * 60 * 1000;

// A search typed to Neo itself, naming no shop.
const PLAIN_SEARCH = /^\s*(?:(?:please|kindly)\s+)?(?:find|search for|i(?:['’]m| am) looking for|i need(?!\s+(?:to|help|a (?:refund|return)|support)\b)|show me(?!\s+(?:everything|all|what|how|where|when|why)\b))\b/i;

type Row = { direction: string; message_type: string; body: string | null; provider_message_id: string };

const isCartRequest = (text: string) => CART_REQUEST.test(text) && !REFUSAL.test(text) && !QUESTION.test(text) && !/\bneo\b/i.test(text);

// An order named outright belongs to order tracking, whatever else the message says.
const OWN_ORDER = /\b(?:(?:my|the|this|that)\s+(?:\p{L}+\s+)?orders?|track(?:ing)?\s+orders?|order\s*(?:#|number|no\b|status))/iu;

// What delivery or paying costs is not an item's price. A “delivery bag” or “payment terminal” is an item.
const OTHER_PRICE = /\b(?:price|fee|cost|charge)s?\s+(?:of|for)\s+(?:(?:the|my)\s+)?(?:delivery|shipping|payment)(?:\s+(?:fee|cost|charge)s?)?(?=\s*(?:$|[.!?,;]|(?:drops?|falls?|reduces?|goe?s|changes?|is|gets?|becomes?|to|in|for|and|when|if|please)\b))|\b(?:delivery|shipping|payment)(?:\s+(?:price|fee|cost|charge)s?)+\b/gi;

/** A request to be told about a price. The caller still has to leave forwarded messages alone. */
export const isWatchRequest = (text: string) => WATCH_REQUEST.test(text.replace(OTHER_PRICE, " "))
  && !OWN_ORDER.test(text) && !/\bneo\b/i.test(text);

/** Cheap routing test, no I/O. True does not mean this module will answer. */
export function outsideShopIntent(event: WhatsAppInboundWebhookEvent): boolean {
  if (event.forwarded) return false;
  const body = event.body ?? "";
  if (event.messageType === "interactive") return body.startsWith(ID) || body.startsWith(ITEM_ID);
  return isCartRequest(body) || isWatchRequest(body) || TYPED_SIZE.test(body) || QUANTITY_ONLY.test(body)
    || ORDINAL.test(body) || (REFERENCE.test(body) && !OWN_ORDER.test(body));
}

const choiceId = (sender: string, requestId: string, size: string, kind = ID) =>
  `${kind}${createHash("sha256").update(JSON.stringify([sender, requestId, size])).digest("hex").slice(0, 32)}`;

const pageName = (url: string) => url.slice(url.lastIndexOf("/") + 1).replace(/\.html$/i, "").replace(/-\d+$/, "").replaceAll("-", " ");

const words = (text: string) => (text.toLowerCase().match(/\p{L}{2,}/gu) ?? []).map(word => word.replace(/(?<=..)s$/, ""));
const itemWords = (text: string) => words(text.replace(/https?:\/\/\S+/g, " ")).filter(word => !FILLER.has(word) && !FILLER.has(`${word}s`));

/** Item words here that the search does not have. */
function otherWords(text: string, topic: string[]): string[] {
  const known = new Set(topic.flatMap(words));
  const shoes = topic.some(line => FOOTWEAR.test(line));
  return itemWords(text).filter(word => !known.has(word) && !(shoes && FOOTWEAR.test(word)));
}

const CART_WORDS = new Set([...QUANTITIES, ...DESCRIBES, ..."a an the it this that them these those both ones pair pairs of".split(" ")]);
const WHOLE_CART = new RegExp(String.raw`^\s*${POLITE}(?:add|put)\s+([\p{L}\d\s]{1,60}?)\s+(?:to|in|into)\s+(?:my|the)\s+(?:(?:${Object.keys(SHOPS).join("|")})\s+)?(?:cart|basket)(?:[\s,]+(?:please|pls|plz|abeg|thanks|thank you))?\s*[.!?]*\s*$`, "iu");
const WHOLE_REFERENCE = /^\s*(?:the|that|those|these)\s+([\p{L}\d\s-]{1,60}?)\s*[?.!]*\s*$/iu;

/**
 * Whether the photo may outlive a typed cart reply: all of it is one cart request, one item named again, a size, a count or a position,
 * and every word is a known cart word or the searched item. A second sentence, a “no” or any other word ends the photo.
 */
function onlyAboutCart(typed: string, named: string): boolean {
  if (TYPED_SIZE.test(typed) || QUANTITY_ONLY.test(typed)) return true;
  if (ORDINAL.test(typed)) return !/^\s*no\b/i.test(typed);
  const said = (WHOLE_CART.exec(typed) ?? WHOLE_REFERENCE.exec(typed))?.[1];
  if (!said) return false;
  const item = new Set(words(named).filter(word => !/^(?:my|photo|picture|pic|image)$/.test(word)));
  return said.toLowerCase().split(/\s+/).every(word => CART_WORDS.has(word) || /^\d{1,2}$/.test(word)
    || words(word).some(known => item.has(known)) || (FOOTWEAR.test(named) && FOOTWEAR.test(word)));
}

/** Item words in a price request, which its own wording does not count towards. */
const watchedOtherWords = (text: string, topic: string[]) => otherWords(text, topic).filter(word => !WATCH_WORDS.has(word));

/**
 * Whether a later message may have moved to something else. Unsure counts as moved: a missed cart reply costs
 * little, and quoting the wrong item costs a lot.
 */
function movedOn(text: string, topic: string[]): boolean {
  if (text.startsWith(ID) || text.startsWith(ITEM_ID) || ORDINAL.test(text)) return false;
  if (CART_REQUEST.test(text)) return otherWords(CART_OBJECT.exec(text)?.[1] ?? "", topic).length > 0;
  const other = isWatchRequest(text) ? watchedOtherWords(text, topic) : otherWords(text, topic);
  if (!other.length) return false;
  return !((REFERS_BACK.test(text) || REFERENCE.test(text)) && other.every(word => DESCRIBES.has(word)));
}

/**
 * The search a cart request is still about: the latest message naming a shop and an item, with nothing
 * about another item since. Rows are newest first, all older than the request.
 */
function currentSearch(request: string, before: Row[]): { search: string; rows: Row[] } | undefined {
  const object = CART_OBJECT.exec(request)?.[1] ?? "";
  // A price request names a search only by an item of its own: “track the price on Jumia” does not.
  const searched = (text: string) => SHOP.test(text)
    && (isWatchRequest(text) ? watchedOtherWords(text, []) : itemWords(text.replace(CART_OBJECT, " "))).length > 0;
  let at = -1;
  let search = request;
  if (!searched(request) && !(SHOP.test(request) && itemWords(object).length)) {
    at = before.findIndex(row => row.direction === "inbound" && searched(row.body ?? ""));
    if (at < 0) return undefined;
    search = before[at].body!;
    const shop = SHOP.exec(request)?.[1].toLowerCase();
    if (shop && shop !== SHOP.exec(search)![1].toLowerCase()) return undefined;
  }
  const since = before.slice(0, at + 1);
  // A photo sent just before belongs to the search only when the search points at it.
  const earlier = before.slice(at + 1);
  const previous = earlier.findIndex(row => row.direction === "inbound");
  const rows = [...since, ...(previous >= 0 && earlier[previous].message_type === "image" && pointsAtPhoto(search) ? earlier.slice(0, previous + 1) : [])];
  // Judged against the search, Neo's answer to a photo before it and Neo's answer to the search itself. A later
  // reply may be about another item, so it never widens the topic.
  const later = since.slice(0, at < 0 ? 0 : at);
  let answered = later.length;
  while (answered > 0 && later[answered - 1].direction === "outbound") answered--;
  const topic = [search, ...[...later.slice(answered), ...rows.slice(since.length)].map(row => row.body ?? "")];
  const moved = later.some(row => row.direction === "inbound" && (row.message_type === "image" || movedOn(row.body ?? "", topic)));
  const another = isWatchRequest(request) && !isCartRequest(request)
    ? watchedOtherWords(request, topic)
    : otherWords(object, topic);
  return moved || another.length ? undefined : { search, rows };
}

/** Whether anything said since the cart request ends it, so that its buttons and follow-ups are dead. */
function replaced(newer: Row[], topic: string[]): boolean {
  return newer.some(row => {
    const text = row.body ?? "";
    if (row.message_type === "interactive") return !text.startsWith(ID) && !text.startsWith(ITEM_ID);
    if (row.message_type === "image") return true;
    if (QUANTITY_ONLY.test(text) || TYPED_SIZE.test(text) || ORDINAL.test(text)) return false;
    const searchedAgain = !isWatchRequest(text) && !REFERENCE.test(text)
      && (PLAIN_SEARCH.test(text) || (SHOP.test(text) && itemWords(text).length > 0));
    return searchedAgain || movedOn(text, topic);
  });
}

const short = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
};

/** “Track the price” straight after a search on Neo: a search is not watched, and saying so sets nothing up. */
function plainSearchWatch(request: string, before: Row[]): OutsideShopReply | undefined {
  const search = before.find(row => row.direction === "inbound" && !isWatchRequest(row.body ?? ""))?.body ?? "";
  if (!PLAIN_SEARCH.test(search) || /\bmy\b/i.test(search) || SHOP.test(search) || SHOP.test(request)
    || watchedOtherWords(request, [search]).length) return undefined;
  return { body: ["I can’t track the price of a search, so nothing is being tracked and I won’t send a price alert.",
    `You asked: “${short(search)}”.`, "Send the search again later to check prices."].join("\n\n") };
}

/** Only a Jumia address ending ".html" is one item; its category and search pages are lists. */
function itemPages(shop: string, rows: Row[]): string[] {
  if (shop !== "Jumia") return [];
  const links = rows.filter(row => row.direction === "outbound")
    .flatMap(row => row.body?.match(/https:\/\/(?:www\.)?jumia\.com\.ng\/[^\s?#)]+\.html\b/gi) ?? []);
  return [...new Set(links)];
}

export async function outsideShopTurn(
  db: AppDatabase,
  event: WhatsAppInboundWebhookEvent,
  actor: { userId: string; chatSessionId: string },
  now: string,
): Promise<OutsideShopReply | undefined> {
  if (!outsideShopIntent(event)) return undefined;
  const owned = await db.queryOne(
    "SELECT 1 FROM chat_sessions WHERE id = $1 AND user_id = $2 AND phone_number = $3",
    [actor.chatSessionId, actor.userId, event.fromPhoneNumber],
  );
  if (!owned) return undefined;
  // Newest first. The message being answered may already be stored, so it is left out.
  const rows = await db.query<Row>(
    `SELECT direction, message_type, body, provider_message_id FROM message_events
     WHERE chat_session_id = $1 AND created_at >= $2 AND created_at <= $3 AND provider_message_id <> $4
     ORDER BY created_at DESC, id DESC LIMIT 16`,
    [actor.chatSessionId, new Date(Date.parse(now) - HISTORY_MS).toISOString(), now, event.providerMessageId],
  );

  const typed = event.body ?? "";
  // A typed size answers Neo's own size question only while that question is the last thing Neo said.
  if (TYPED_SIZE.test(typed) && !SIZE_PROMPT.test(rows.find(row => row.direction === "outbound")?.body ?? "")) return undefined;
  const answering = event.messageType === "interactive" || TYPED_SIZE.test(typed);
  // “x2” or “two please” counts only while the cart reply is the last thing Neo said.
  const counting = event.messageType === "text" && QUANTITY_ONLY.test(typed);
  if (counting && !CART_REPLY.test(rows.find(row => row.direction === "outbound")?.body ?? "")) return undefined;
  // Naming the item again, or picking one of several, only continues the cart reply Neo has just given.
  const ordinal = event.messageType === "text" ? ORDINAL.exec(typed)?.[1].toLowerCase() : undefined;
  const referring = event.messageType === "text" && !ordinal && !answering && !counting && !isCartRequest(typed)
    && !isWatchRequest(typed) && REFERENCE.test(typed) && !OWN_ORDER.test(typed);
  if ((ordinal || referring) && !(rows[0]?.direction === "outbound" && CART_REPLY.test(rows[0].body ?? ""))) return undefined;
  const continuing = answering || counting || Boolean(ordinal) || referring;
  let request = { text: typed, id: event.providerMessageId };
  let before = rows;
  let newer: Row[] = [];
  if (continuing) {
    const at = rows.findIndex(row => row.direction === "inbound" && CART_REQUEST.test(row.body ?? ""));
    if (at < 0 || !isCartRequest(rows[at].body!)) return undefined;
    request = { text: rows[at].body!, id: rows[at].provider_message_id };
    before = rows.slice(at + 1);
    newer = rows.slice(0, at).filter(row => row.direction === "inbound");
  }
  // A button id counts only when it was tapped; typed, it is just text.
  const sizeIn = (row: Row) => row.message_type === "interactive"
    ? SIZES.find(size => choiceId(event.fromPhoneNumber, request.id, size) === row.body)
    : typedSize(row.body ?? "");
  const tappedItem = event.messageType === "interactive" && typed.startsWith(ITEM_ID);
  const given = answering && !tappedItem
    ? event.messageType === "interactive"
      ? SIZES.find(size => choiceId(event.fromPhoneNumber, request.id, size) === typed)
      : typedSize(typed)
    : undefined;
  if (answering && !tappedItem && !given) return undefined;
  // A size already given for this request still stands when only the quantity or the item follows.
  const chosen = given ?? (continuing ? newer.map(sizeIn).find(Boolean) : undefined);

  const current = currentSearch(request.text, before);
  if (!current) return isWatchRequest(typed) ? plainSearchWatch(typed, before) : undefined;
  if (continuing && replaced(newer, [current.search, ...current.rows.map(row => row.body ?? "")])) return undefined;
  const said = current.rows.filter(row => row.direction === "inbound");
  const texts = [request.text, current.search, ...said.map(row => row.body ?? "")];
  const named = current.search;
  // Only a size or item tap, or typed words that are all about the cart. A caption on another photo or file never keeps the earlier one.
  const photoLinked = pointsAtPhoto(named) && (event.messageType === "interactive" || (event.messageType === "text" && onlyAboutCart(typed, named)));
  const shop = SHOPS[SHOP.exec(named)![1].toLowerCase()];

  const price = texts.map(text => PRICE_LIMIT.exec(text)?.[0]).find(Boolean);
  const pages = itemPages(shop, current.rows);
  const noWatch = `I can’t watch prices on ${shop}, so nothing is being tracked and I won’t send a price alert.`;
  // The words must be the item's own. A colour or fit Neo never saw is repeated back to be checked, not confirmed.
  let described: string | undefined;
  if (referring) {
    const topic = [...texts, ...current.rows.map(row => row.body ?? "")];
    if (!itemWords(typed).length || otherWords(typed, topic).some(word => !DESCRIBES.has(word))) return undefined;
    described = typed.replace(/^\s*(?:(?:i mean|no|yes|sorry)[\s,]+)?(?:the|that|those|these)\s+|[?.!\s]+$/gi, "");
  }

  // Order is only meaningful when the pages came in one message.
  const listed = pages.length > 1 && pages.length <= 10;
  const inOneMessage = current.rows.some(row => row.direction === "outbound" && pages.every(page => row.body?.includes(page)));
  const pageFor = (text: string, tapped: boolean) => {
    const word = ORDINAL.exec(text)?.[1].toLowerCase();
    if (word) return inOneMessage && listed ? pages[word === "last" ? pages.length - 1 : ORDINALS.indexOf(word)] : undefined;
    return tapped ? pages.find(page => choiceId(event.fromPhoneNumber, request.id, page, ITEM_ID) === text) : undefined;
  };
  const own = pageFor(typed, event.messageType === "interactive");
  const selected = own ?? (continuing ? newer.map(row => pageFor(row.body ?? "", row.message_type === "interactive")).find(Boolean) : undefined);
  if ((tappedItem || ordinal) && !own) return undefined;

  if (!continuing && !isCartRequest(typed)) {
    const check = pages.length === 1 ? pages[0] : `the item on ${shop}`;
    return { photoLinked, body: [noWatch, [`You asked: “${short(named)}”.`, price && !named.includes(price) ? `Price limit you gave: ${price}.` : ""].filter(Boolean).join(" "),
      `To check the price, open ${check} again later.`].join("\n\n") };
  }

  // The latest quantity said for this request wins.
  const word = [typed, ...newer.map(row => row.body ?? "").filter(text => QUANTITY_ONLY.test(text)), request.text]
    .map(text => (QUANTITY_ONLY.exec(text) ?? QUANTITY.exec(text))?.slice(1).find(Boolean)?.toLowerCase()).find(Boolean);
  const quantity = word ? (QUANTITIES.indexOf(word) + 1 || Number(word)) : undefined;
  const set = quantity ? `set the quantity to ${quantity}` : "choose how many";
  const cannot = `I can’t add items to a ${shop} cart, and nothing has been added to any cart.`;
  const one = selected ?? (pages.length === 1 ? pages[0] : undefined);
  const offerItems = !one && listed;
  const where = one
    ? `Open this item page: ${one}`
    : pages.length
      ? `Open the one item you want from the ${shop} links above${offerItems ? " or choose it below" : ""}`
      : `Open the exact item you want on ${shop} (a page that lists several items is not one item yet)`;

  const check = described ? `You described it as “${short(described)}”. Check that before you add it.` : "";
  const noted = (tappedItem || ordinal) && selected ? `Item ${pages.indexOf(selected) + 1} noted. ` : "";
  if (chosen && !offerItems) {
    return { photoLinked, body: [`${noted || `Size ${chosen} noted. `}${cannot}`, check, `${where}, then choose size ${chosen}, ${set} and add it there.`,
      "Check that your size is in stock on that page."].filter(Boolean).join("\n\n") };
  }

  const photo = photoLinked && said.some(row => row.message_type === "image");
  const kept = [`You asked: “${short(named)}”.`, photo ? "I also have the photo you sent in this chat." : "",
    price && !named.includes(price) ? `Price limit you gave: ${price}.` : "",
    quantity ? `Quantity you want: ${quantity}.` : ""].filter(Boolean).join(" ");
  const size = chosen ?? texts.map(text => SIZE_GIVEN.exec(text)?.[1] ?? typedSize(text)).find(Boolean);
  // Neo's own reply to a photo is often the only place the item is put into words.
  const footwear = [...texts, ...current.rows.map(row => row.body ?? "")].some(text => FOOTWEAR.test(text));
  const listSizes = footwear && !size && !offerItems;
  const next = listSizes
    ? `${where}. Which size do you wear? Choose below, or type “size 43”.`
    : `${where}, ${size ? `choose size ${size}` : "choose your size or option"}, ${set} and add it there.`;

  return {
    photoLinked,
    body: [`${noted}${cannot}`, ALSO_WATCH.test(request.text) || WATCH_REQUEST.test(request.text) ? noWatch : "", kept, check, next,
      offerItems ? pages.map((page, index) => `${index + 1}. ${short(pageName(page))}`).join("\n") : "",
      listSizes || offerItems ? "" : "Or tell me the size or option you want and I can search for it again."].filter(Boolean).join("\n\n"),
    ...(listSizes ? { choices: SIZES.map(value => ({ id: choiceId(event.fromPhoneNumber, request.id, value), title: `Size ${value}` })) } : {}),
    ...(offerItems ? { button: "Choose item", choices: pages.map((page, index) => ({
      id: choiceId(event.fromPhoneNumber, request.id, page, ITEM_ID), title: `Item ${index + 1}`, description: pageName(page).slice(0, 72),
    })) } : {}),
  };
}
