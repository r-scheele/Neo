/**
 * Private product requests in chat (#976 phases A and C). Deterministic: no model or provider, and nothing here
 * sends a message. Alerts are offered only where the caller says a working alert path exists.
 * The caller resolves the participant and route on the server, handles STOP, support and safety first,
 * and runs `handleSavedRequestTurn` in its own transaction beside inbound deduplication and the reply.
 */
import { isDeepStrictEqual } from "node:util";

import {
  approveDemandReview, changeDemandRequest, closeDemandAlertReviews, createDemandRequest, DemandRequestError, discardDemandReview, editDemandRequest,
  getDemandRequest, getDemandReview, listDemandRequests, openDemandReview, silenceDemandRequest,
  type DemandAlertChoice, type DemandRequest, type DemandRequirements, type DemandReview,
} from "../../../platform/neo-api/src/neo-core/demand-requests";
import { approveDemandAlert } from "../../../platform/neo-api/src/neo-core/demand-alerts";
import {
  getNotificationPermission, getNotificationPreferences, setNotificationPause, setNotificationPreferences, setNotificationWeekendsOnly,
} from "../../../platform/neo-api/src/shared/notifications/preferences";
import { hasForeignPrice, parseNigerianPriceConstraint, PRICE_AMOUNT } from "../../../platform/neo-api/src/commerce/commerce-language";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";

export type SavedRequestControl = { id: string; title: string };
export type SavedRequestReply = {
  replyText: string;
  controls: SavedRequestControl[];
  /** The one review the next typed message may answer. */
  prompt?: string;
};

const PURPOSE = "item_match_alerts";
const CONTROL = /^saved-request:(?:(page|pick):([1-9]\d?)|(confirm|discard|show|edit|pause|resume|cancel|fulfil|silence|offer|each|daily|allow):([0-9a-f-]{36})(?::([1-9]\d{0,8}))?)$/;
// A new budget waiting for its request to be chosen: the amount in kobo, then a page or one request and its version.
const REBUDGET = /^saved-request:budget:([1-9]\d{0,15}):(?:([1-9]\d?)|([0-9a-f-]{36}):([1-9]\d{0,8}))$/;
const SAVE = /^\s*save\s+(?:a\s+|this\s+)?request\s*(?::|for\b)/i;
const LIST = /^\s*(?:(?:show|list)\s+)?(?:my\s+(?:saved\s+)?|saved\s+)requests\s*[.!?]?$/i;
const CANCEL = /^\s*(?:cancel\s+(?:my\s+|the\s+)?(?:saved\s+)?(?:shopping\s+)?request|stop\s+looking(?:\s+for\s+(?:this|it|that))?)\s*[.!?]?$/i;
const SILENCE = /^\s*(?:stop|turn off)\s+(?:my\s+)?(?:saved\s+)?request\s+alerts\s*[.!?]?$/i;

const MONITORING = /^\s*show\s+me\s+what\s+you(?:\s*['’]\s*re|\s+are)\s+(?:monitoring|watching|looking\s+for)(?:\s+for\s+me)?\s*[.!?]*$/i;
const NOW = /^\s*(?:please[\s,]+)?(?:let\s+me\s+know|notify\s+me|alert\s+me|tell\s+me)\s+(?:immediately|at\s+once|straight\s+away|right\s+away)\s*[.!?]*$/i;
const DAILY = /^\s*(?:please[\s,]+)?send\s+me\s+(?:a\s+)?daily\s+(?:summary|digest)\s*[.!?]*$/i;
const PAUSE = /^\s*pause\s+(?:my\s+)?(?:item\s+)?alerts\s*[.!?]*$/i;
const RESUME = /^\s*(?:resume|unpause)\s+(?:my\s+)?(?:item\s+)?alerts\s*[.!?]*$/i;
const QUIET = /^\s*(?:please[\s,]+)?do(?:n\s*['’]?\s*t|\s+not)\s+(?:message|disturb|text)\s+me\s+after\s+(1[0-2]|[1-9])(?::([0-5]\d))?\s*pm\s*[.!?]*$/i;
const WEEKENDS = /^\s*(?:please[\s,]+)?(?:only\s+(?:notify|alert|message|tell)\s+me|(?:notify|alert|message|tell)\s+me\s+only)\s+(?:on\s+|at\s+)?(?:the\s+)?weekends?\s*[.!?]*$/i;
const ANY_DAY = /^\s*(?:please[\s,]+)?(?:notify|alert|message|tell)\s+me\s+(?:on\s+)?(?:any|every)\s*day\s*[.!?]*$/i;
const BUDGET = /^\s*(?:change|set|update|make)\s+my\s+budget\s+(?:to\s+)?(.+?)[.!?]*$/i;

const WHEN_FOUND = /^\s*(?:(?:yes|ok(?:ay)?)[\s,]+)?(?:please[\s,]+)?(?:let\s+me\s+know|notify\s+me|alert\s+me|tell\s+me)\s+(?:when|once|if)\s+(?:you\s+(?:find|see|get)(?:\s+(?:one|it|any))?|(?:one|it)\s+is\s+(?:listed|available))\s*[.!?]*$/i;

const OPENING = /^\s*(?:(?:hi|hello|hey|please|pls|abeg)[\s,!]+)*(?:(?:(?:i(?:\s*['’]\s*m|\s+am|m)?|am)\s+)?(?:looking|searching)\s+for|i\s+(?:need|want)(?:\s+to\s+buy)?|find\s+me)\s+/i;
// Asks that are not for an item: another part of Neo answers these.
const NOT_ITEM = /^(?:to|help|support|my|our|updates?|status|news|order|parcel)\b|\bmy\s+(?:order|parcel|package|delivery|payment|money)\b|\b(?:order|payment|delivery|booking)\s+(?:confirmation|updates?|status|receipt|number)\b|\b(?:refunds?|jobs?|vacanc(?:y|ies)|scholarships?|internships?|employment)\b/i;
// The whole ending must be the ask to be told. Any condition written after it stops the sentence matching.
const TELL = /[\s.!,;]*(?:\b(?:and|then)\s+)?(?:\b(?:please|pls|abeg)\s+)?\b(?:let\s+me\s+know|notify\s+me|alert\s+me|tell\s+me|message\s+me)(?:\s+(?:immediately|at\s+once|please))?(?:\s+(?:when|once|if|as\s+soon\s+as)\s+(?:you\s+(?:find|see|get|have)(?:\s+(?:one|it|any|some|them))?|(?:one|it|any)\s+(?:is\s+|gets\s+)?(?:listed|available|posted|comes(?:\s+up)?)))?[\s.!?]*$/i;

// “Track the price” and nothing else: an item, a shop, an order or a refusal in the sentence belongs elsewhere.
const TRACK = /^\s*(?:(?:please|pls|abeg|kindly|ok(?:ay)?|yes|now|also|can you|could you)[\s,]+)*(?:track|watch|monitor|follow)\s+(?:(?:the|this|that|its)\s+)?prices?(?:\s+for\s+me)?(?:[\s,]+please)?\s*[.!?]*$/i;
// A home, or another seller: a known marketplace, a web address, or anything bought “on” or “from” somewhere but Neo.
const NOT_NEO_ITEM = /\b(?:jumia|konga|jiji|temu|aliexpress|alibaba|amazon|shein|ebay|walmart|etsy|facebook|instagram|tiktok|marketplace|apartment|flat(?!\s+(?:shoes?|sandals?|screens?))|bedroom|duplex|bungalow|house|rent)\b|[a-z0-9-]\.(?:com|ng|net|co)\b|\b(?:on|from|via)\s+(?!neo\b)\p{L}/iu;
// Money that is not naira. The shared price parser reads any amount as naira, so these are refused first.
const FOREIGN_MONEY = /[$£€¥]|\b(?:usd|gbp|eur|ghs|kes|zar|cad|aud|inr|aed|sar|cny|jpy|chf|dollars?|pounds?|euros?|cedis?|shillings?|rands?|bucks?|rupees?|yen|yuan|dirhams?|riyals?|francs?)\b/i;
// An amount left over after the limit: marked, scaled, grouped or long. “4K TV” is a screen, not money.
const ANOTHER_AMOUNT = /₦|\bngn\b|\bnaira\b|\bn\d|\d\s?[km]\b(?!\s*(?:tv|uhd|monitor))|\d{1,3}(?:,\d{3})+|\b\d{4,}\b/i;
const UNLIMITED = /\b(?:at\s+)?(?:any price|no (?:price )?limit|no budget)\b/i;

/** One price in the customer's words, written as naira: ₦, NGN, “naira”, N90,000, or a k or m amount. */
function nairaCeiling(words: string) {
  const price = parseNigerianPriceConstraint(words);
  if (!price || price.maximumPriceNaira === undefined || parseNigerianPriceConstraint(words.slice(price.end))) return false;
  const written = words.slice(price.start, price.end) + /^\s*(?:naira\b)?/i.exec(words.slice(price.end))![0];
  // “… ₦20,000, make it ₦15k” states two limits, and which one was meant is not for Neo to choose.
  if (ANOTHER_AMOUNT.test(words.slice(0, price.start) + " " + words.slice(price.start + written.length))) return false;
  return /₦|\bngn|\bnaira\b|(?:^|\s)n(?=\s?\d)|\d\s?[km]\b/i.test(written);
}

const itemTokens = (value = "") => (value.toLowerCase().match(/[a-z0-9]+/g) ?? []).sort().join(" ");

/** `item` marks an offer for the product the planner named for a search that Neo answered with web links. */
type Offer = { id: string; query: string; words?: string; item?: boolean };

/** Pure: whether the message is the bare ask to watch or track a price. */
export const asksToWatchPrice = (body: string | undefined) => TRACK.test(body ?? "");

/** Pure: the product alone, without a price or other terms, so nothing is filled in that was not confirmed. */
export function namedProduct(query: string | undefined): string | undefined {
  const product = query?.trim() ? readSearch(query).requirements.product : undefined;
  return product && product.length <= 200 && !NOT_ITEM.test(product) ? product : undefined;
}

/**
 * The request terms an offered search can be saved with, taken from what the customer typed: a naira limit and the
 * item. The search that ran must be for that item and carry no other limit, so nothing is filled in from the query.
 */
function offeredTerms(offer: Offer | undefined): SearchDetails | undefined {
  const words = offer?.words;
  if (!words || NOT_NEO_ITEM.test(words) || NOT_NEO_ITEM.test(offer.query) || FOREIGN_MONEY.test(words) || UNLIMITED.test(words)
    || !nairaCeiling(words)) return undefined;
  const typed = readSearch(words);
  const searched = readSearch(offer.query);
  const { product, priceCeiling } = typed.requirements;
  const limit = searched.requirements.priceCeiling;
  return product && priceCeiling && !typed.unsupported.length && !searched.unsupported.length && !NOT_ITEM.test(product)
    && itemTokens(product) === itemTokens(searched.requirements.product)
    && (limit === undefined || limit?.amountMinor === priceCeiling.amountMinor) ? typed : undefined;
}

/**
 * Pure: what “track the price” may offer to save. `previousBody` is the customer's message just before this one in
 * the same chat, and must be the very search that was offered. The caller still checks that the offer is this chat's,
 * on this route, and recent. Nothing is offered when any of it is missing.
 */
export function priceTrackOffer(body: string | undefined, offer: Offer | undefined, previousBody: string | undefined):
  DemandRequirements | undefined {
  if (!TRACK.test(body ?? "") || !previousBody || previousBody.trim().slice(0, 500) !== offer?.words) return undefined;
  return offeredTerms(offer)?.requirements;
}

/**
 * Pure: what a buyer's sentence asks for. `notify` says they also asked to be told. Location is never assumed:
 * `around` is their own words, and they choose what it means.
 */
export function buyerWant(body: string): (SearchDetails & { notify: boolean }) | undefined {
  const opening = OPENING.exec(body);
  if (!opening) return undefined;
  const rest = body.slice(opening[0].length);
  const tell = TELL.exec(rest);
  const words = (tell ? rest.slice(0, tell.index) : rest).replace(/\bfairly[\s-]+used\b/gi, "used");
  const found = readSearch(words);
  const product = found.requirements.product;
  return product && !NOT_ITEM.test(product) ? { ...found, notify: Boolean(tell) } : undefined;
}

export function savedRequestProduct(body: string): string | undefined {
  if (!SAVE.test(body)) return undefined;
  const rest = body.replace(SAVE, "").trim();
  return (buyerWant(rest) ?? parseRequestDetails(rest, "product")).requirements.product;
}

type Intent = "control" | "save" | "list" | "cancel" | "silence" | "details" | "each" | "daily" | "pause-alerts" | "resume-alerts"
  | "quiet" | "weekends" | "any-day" | "budget" | "when-found" | "track-price" | "foreign-price";

/**
 * Pure: whether this turn belongs to saved requests. `controlId` is only ever a tap the caller resolved from a
 * control Neo sent to this chat. The same id typed, quoted or forwarded is `untrusted` and changes nothing.
 * With an open prompt any other typed text answers it; the caller first keeps commands that belong elsewhere.
 */
export function savedRequestIntent(input: { body?: string; controlId?: string; forwarded?: boolean; prompt?: string; offer?: Offer }):
  Intent | "untrusted" | undefined {
  if (input.controlId) return input.forwarded ? "untrusted" : CONTROL.test(input.controlId) || REBUDGET.test(input.controlId) ? "control" : undefined;
  const body = input.body?.trim() ?? "";
  if (body.startsWith("saved-request:")) return "untrusted";
  if (input.forwarded) return undefined;
  // Without a savable search this is left to the caller's own reply, and never read as a detail of an open prompt.
  if (TRACK.test(body)) return input.offer?.item || offeredTerms(input.offer) ? "track-price" : undefined;
  if (SAVE.test(body)) return "save";
  if (LIST.test(body)) return "list";
  if (CANCEL.test(body)) return "cancel";
  if (SILENCE.test(body)) return "silence";
  if (WHEN_FOUND.test(body)) return "when-found";
  if (MONITORING.test(body)) return "list";
  if (NOW.test(body)) return "each";
  if (DAILY.test(body)) return "daily";
  if (PAUSE.test(body)) return "pause-alerts";
  if (RESUME.test(body)) return "resume-alerts";
  if (QUIET.test(body)) return "quiet";
  if (WEEKENDS.test(body)) return "weekends";
  if (ANY_DAY.test(body)) return "any-day";
  if (BUDGET.test(body)) return "budget";
  const want = buyerWant(body);
  if (want?.notify) return "save";
  if (want?.unsupported.includes(NOT_NAIRA) && PRICE_LIMIT_WORDS.test(body)) return "foreign-price";
  // A typed button word is not a detail and not a tap: it must not act, or withdraw what is being shown.
  if (input.prompt && /^(?:yes|no|ok(?:ay)?|confirm|save|keep|discard|cancel)[.!]*$/i.test(body)) return "untrusted";
  return input.prompt && body ? "details" : undefined;
}

/** Kobo from a written amount, without binary fractions. A bare number is refused as ambiguous. */
export function parseNaira(text: string): number | undefined {
  const match = /^(₦|ngn\s?|n(?=\d))?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,3}))?\s?(k|m)?(\s?naira)?$/i.exec(text.trim());
  if (!match) return undefined;
  const [, mark, whole, fraction = "", unit, word] = match;
  if (!mark && !unit && !word) return undefined;
  const scale = unit?.toLowerCase() === "m" ? 8 : unit ? 5 : 2;
  if (fraction.length > (unit ? 3 : 2)) return undefined;
  const kobo = BigInt(whole!.replace(/,/g, "") + fraction.padEnd(scale, "0"));
  return kobo > 0n && kobo <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(kobo) : undefined;
}

/**
 * Details separated by commas or semicolons. Each part must be one understood detail in full, so a condition
 * that cannot be saved is reported and never dropped into a broader request.
 */
export function parseRequestDetails(text: string, first: "product" | "detail"): { requirements: DemandRequirements; unsupported: string[] } {
  const parts = text.split(/[;\n]|,(?!\d{3}(?!\d))/).map((part) => part.trim().replace(/[.!]+$/, "")).filter(Boolean);
  const requirements: DemandRequirements = {};
  const unsupported: string[] = [];
  const product = first === "product" ? parts.shift() : undefined;
  if (product) requirements.product = product;
  if (product && hasForeignPrice(product)) unsupported.push(NOT_NAIRA);
  const set = <K extends keyof DemandRequirements>(key: K, value: DemandRequirements[K], part: string) => {
    if (requirements[key] === undefined) requirements[key] = value; else unsupported.push(part);
  };
  for (const part of parts) {
    let match: RegExpExecArray | null;
    if ((match = /^(\d{1,6})\s?(gb|tb)$/i.exec(part))) set("storageGb", Number(match[1]) * (match[2]!.toLowerCase() === "tb" ? 1024 : 1), part);
    else if ((match = /^size\s+(.+)$/i.exec(part))) set("size", match[1]!, part);
    else if ((match = /^(new|used|refurbished|any)(?: condition)?$/i.exec(part))) set("condition", match[1]!.toLowerCase() as "new", part);
    else if (/^(?:no (?:price )?limit|any price)$/i.test(part)) set("priceCeiling", null, part);
    else if ((match = /^(under|below|less than|max|maximum|at most|up to)\s+(.+)$/i.exec(part)) && parseNaira(match[2]!) !== undefined) {
      const boundary = /under|below|less/i.test(match[1]!) ? "below" : "at_most";
      set("priceCeiling", { amountMinor: parseNaira(match[2]!)!, currency: "NGN", boundary }, part);
    } else if ((match = /^within\s+(\d{1,3})\s?km\s+of\s+(.+)$/i.exec(part))) {
      set("location", { area: match[2]!, flexibility: "within_radius", radiusKm: Number(match[1]) }, part);
    } else if ((match = /^(.+?)\s+only$/i.exec(part))) set("location", { area: match[1]!.replace(/^in\s+/i, ""), flexibility: "this_area" }, part);
    else if ((match = /^anywhere(?:\s+(?:from|around|near)\s+(.+))?$/i.exec(part))) {
      set("location", { area: match[1] ?? "Anywhere", flexibility: "anywhere" }, part);
    } else unsupported.push(part.slice(0, 120));
  }
  return { requirements, unsupported: unsupported.slice(0, 10) };
}

const NOT_NAIRA = "a price that is not in naira";
// The amount is offered as a limit to search by, not merely named, as in “a 100 dollar print”: a limit word before it, a
// range, or “or less” after it. A limit word must touch the amount, so the “Max” of “13 Pro Max case” is not one.
const LIMIT = String.raw`\b(?:under|below|less than|at most|maximum|max|up to|not more than|budget|price limit)(?:\s+price)?(?:\s+(?:of|is))?(?:\s+(?:about|around|roughly|just))?`;
const PRICE_LIMIT_WORDS = new RegExp([
  String.raw`${LIMIT}[\s:]*${PRICE_AMOUNT}`,
  String.raw`\b(?:between|from)\s+${PRICE_AMOUNT}\s*(?:and|to|-|–)\s*${PRICE_AMOUNT}`,
  String.raw`[$£€¥₹]\s*\d[\d,.]*[km]?\s*(?:-|–|to)\s*[$£€¥₹]?\s*\d`,
  String.raw`${PRICE_AMOUNT}\s*(?:or (?:less|below|under|lower)|max\b|maximum\b|at most\b|tops\b|budget\b)`,
].join("|"), "i");

type SearchDetails = { requirements: DemandRequirements; unsupported: string[]; around?: string };

/**
 * One search that found nothing, as request details. `words` is what the buyer typed and `query` is what was
 * searched, which may carry a cap Neo formatted itself. The buyer's own words and limit win. The query supplies
 * the product only when those words do not name it (a follow-up such as "make it under 300k").
 */
export function searchDetails(query: string, words?: string): SearchDetails {
  const searched = readSearch(query);
  if (!words) return searched;
  const typed = readSearch(words);
  // The searched text may have lost the currency the customer wrote, so its limit is not borrowed then.
  if (hasForeignPrice(words)) delete searched.requirements.priceCeiling;
  const tokens = (value = ""): string[] => value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const named = tokens(words);
  const priceCeiling = typed.requirements.priceCeiling === undefined ? searched.requirements.priceCeiling : typed.requirements.priceCeiling;
  const found = searched.requirements.product && tokens(searched.requirements.product).every((token) => named.includes(token))
    ? typed : { ...searched, unsupported: [...new Set([...searched.unsupported, ...typed.unsupported])] };
  return { ...found, requirements: { ...found.requirements, ...(priceCeiling !== undefined ? { priceCeiling } : {}) } };
}

/**
 * Only a price, one storage size, a stated condition and a closing "around X" are taken out. Every other word
 * stays in the product, so nothing is widened.
 */
function readSearch(query: string): SearchDetails {
  const requirements: DemandRequirements = {};
  const unsupported: string[] = [];
  // The search drops commas, so "₦200,000" arrives as "₦200 000". Only an amount after a price mark is rejoined.
  let text = query.trim().replace(/\s+/g, " ").replace(
    /((?:₦|\bngn|\bn(?=\d)|\b(?:under|below|less than|maximum|max|at most|up to|not more than|budget|between|and|from))\s?\d{1,3})((?: \d{3})+)(?![\w.])/gi,
    (_, head: string, groups: string) => head + groups.replace(/ /g, ""));
  if (UNLIMITED.test(text)) {
    requirements.priceCeiling = null;
    text = text.replace(UNLIMITED, " ").trim();
  }
  const ceilings: { naira: number; boundary: "below" | "at_most" }[] = [];
  // A price in another currency is reported, so that nothing is saved with its digits read as naira.
  const foreign = hasForeignPrice(query);
  if (foreign) unsupported.push(NOT_NAIRA);
  for (let price = foreign ? undefined : parseNigerianPriceConstraint(text); price; price = parseNigerianPriceConstraint(text)) {
    // "Max" is part of many product names, so it is never taken out. That can only make the request narrower.
    const start = price.start + (/^max\b/i.exec(price.matchedText)?.[0].length ?? 0);
    const before = /(?:\b(?:under|below|less than|maximum|at most|up to|not more than))?\W*$/i.exec(text.slice(0, start))![0];
    // Without a clear "at most", the limit is exclusive.
    const boundary = /\b(?:maximum|at most|up to|not more than)\b/i.test(before + price.matchedText) ? "at_most" : "below";
    if (price.minimumPriceNaira !== undefined) unsupported.push("a minimum price");
    if (price.maximumPriceNaira !== undefined) ceilings.push({ naira: price.maximumPriceNaira, boundary });
    text = `${text.slice(0, start - before.length)} ${text.slice(price.end)}`.replace(/\s+/g, " ").trim();
  }
  if (ceilings.length) {
    // Mixed limits keep the strictest: the lowest amount, and exclusive if any wording of it is.
    const lowest = Math.min(...ceilings.map((ceiling) => ceiling.naira));
    const exclusive = ceilings.some((ceiling) => ceiling.naira === lowest && ceiling.boundary === "below");
    requirements.priceCeiling = { amountMinor: lowest * 100, currency: "NGN", boundary: exclusive ? "below" : "at_most" };
  }
  const sizes = [...text.matchAll(/\b(\d{1,4})\s?(gb|tb)\b/gi)];
  if (sizes.length === 1) {
    requirements.storageGb = Number(sizes[0]![1]) * (sizes[0]![2]!.toLowerCase() === "tb" ? 1024 : 1);
    text = text.replace(sizes[0]![0], " ");
  }
  const condition = /\b(brand new|used|refurbished)\b/i.exec(text);
  if (condition) {
    requirements.condition = condition[1]!.toLowerCase() === "brand new" ? "new" : condition[1]!.toLowerCase() as "used";
    text = text.replace(condition[0], " ");
  }
  // Removing a detail leaves its commas behind.
  text = text.replace(/\s+/g, " ").replace(/(?:\s*[,;])+(?=\s*[,;])/g, "").replace(/\s+(?=[,;])/g, "").replace(/[,;.!?\s]+$/, "");
  const around = /\s(?:around|near)\s+([^,;]{2,60})$/i.exec(text);
  if (around) text = text.slice(0, around.index);
  const product = text.replace(/^how about (?:this |that )?(.+) instead$/i, "$1")
    .replace(/^(?:(?:please|pls|abeg|hi|hello|can you|could you|help me)[\s,]+)*/i, "").replace(/^(?:(?:find|get|show)\s+(?:me\s+)?|i\s+(?:want|need)\s+|(?:i(?:'|’| a)m\s+)?looking\s+for\s+)?(?:(?:an?|the|some)\s+)?/i, "")
    .replace(/[\s,;]+$/, "");
  // "around Tanke, Ilorin" holds a comma, so it is taken out after the other details have gone.
  const place = !around && /[\s,]+(?:around|near)\s+([a-z][a-z .'’-]{1,40},\s*[a-z][a-z .'’-]{1,30})$/i.exec(product);
  const named = place ? product.slice(0, place.index) : product;
  if (named) requirements.product = named;
  const where = place ? place[1] : around?.[1];
  return { requirements, unsupported, ...(where ? { around: where.trim() } : {}) };
}

const naira = (kobo: number) => `₦${Math.floor(kobo / 100).toLocaleString("en-NG")}${kobo % 100 ? `.${String(kobo % 100).padStart(2, "0")}` : ""}`;
const until = (iso: string) => new Intl.DateTimeFormat("en-NG", { timeZone: "Africa/Lagos", dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

function describe(value: DemandRequirements): string {
  const { location, priceCeiling } = value;
  return [
    value.product,
    value.variant,
    value.storageGb && `${value.storageGb}GB`,
    value.size && `size ${value.size}`,
    value.condition && (value.condition === "any" ? "any condition" : value.condition),
    location && (location.flexibility === "anywhere" ? "anywhere" : location.flexibility === "this_area" ? `${location.area} only`
      : `within ${location.radiusKm}km of ${location.area}`),
    priceCeiling === null ? "no price limit" : priceCeiling && `${priceCeiling.boundary === "below" ? "below" : "at most"} ${naira(priceCeiling.amountMinor)}`,
  ].filter(Boolean).join(", ");
}

const ASK = {
  product: "the item", condition: "condition (new, used, refurbished or any)",
  location: "area (“Tanke only”, “within 5km of Tanke” or “anywhere”)",
  priceCeiling: "price (“under ₦370,000”, “at most ₦370,000” or “no limit”)",
} as const;
const reply = (replyText: string, controls: SavedRequestControl[] = [], prompt?: string): SavedRequestReply =>
  ({ replyText, controls, ...(prompt ? { prompt } : {}) });
const control = (action: string, id: string, title: string, version?: number): SavedRequestControl =>
  ({ id: `saved-request:${action}:${id}${version ? `:${version}` : ""}`, title });
const open = (request: DemandRequest) => request.state === "draft" || request.state === "active" || request.state === "paused";
const ALERTS = { none: "off", each_match: "each match", daily_digest: "daily summary" } as const;
const alerting = (value: DemandRequirements) => (value.notify ?? "none") !== "none";
const alerts = (value: DemandRequirements) => `Alerts: ${ALERTS[value.notify ?? "none"]}.`;

const alertChoices = ({ id, version }: DemandRequest) =>
  [control("each", id, "Tell me at once", version), control("daily", id, "Daily summary", version)];

function actions(request: DemandRequest, available?: boolean): SavedRequestControl[] {
  const { id, version, state } = request;
  if (!open(request)) return [];
  return [
    ...(available && state === "active" && !alerting(request.requirements) ? alertChoices(request) : []),
    control("edit", id, "Edit", version),
    ...(state === "active" ? [control("pause", id, "Pause", version)] : state === "paused" ? [control("resume", id, "Resume", version)] : []),
    ...(state === "draft" ? [] : [control("fulfil", id, "Mark found", version)]),
    ...(alerting(request.requirements) ? [control("silence", id, "Alerts off", version)] : []),
    control("cancel", id, "Cancel request", version),
  ];
}

const summary = (request: DemandRequest) =>
  `${describe(request.requirements)}\nStatus: ${request.state}. ${alerts(request.requirements)} Expires ${until(request.expiresAt)}.`;

type Turn = {
  participantId: string; tenantId: string; routeBinding: string; inboundEventId: string;
  body?: string; controlId?: string; forwarded?: boolean; prompt?: string; now?: number;
  /** True only where a public item link and alert dispatch are both composed. Nothing is offered otherwise. */
  alertsAvailable?: boolean;
  /** The current search that found nothing, and the id of the button shown with it. */
  offer?: Offer;
  /** The customer's message just before this one in the same chat. Needed to answer “track the price”. */
  previousBody?: string;
};

const NAIRA_ONLY = "I can only search with a price in naira, so nothing was searched or saved. Send it again with the most you want to pay in naira, like “Find me a phone under ₦200,000”.";
const UNTRACKED = "I can’t track prices or send a price alert. Nothing was saved. Search for the item with the most you want to pay, then ask me again.";

/** Says what cannot be done and offers the existing private request. Writes nothing: the button does that. */
function trackPrice(turn: Turn): SavedRequestReply {
  const terms = turn.offer?.item ? searchDetails(turn.offer.query).requirements
    : priceTrackOffer(turn.body, turn.offer, turn.previousBody);
  if (!terms) return reply(UNTRACKED);
  // A saved request matches listings; it never follows one item. Alerts are promised only where they can be sent.
  const [cannot, next] = turn.alertsAvailable
    ? ["I can’t watch the price of one particular item, on Neo or at another shop.",
      "Once it is saved you can turn on match alerts. They cover a Neo listing whose name or model is "
        + `“${terms.product}” and fits these terms, including one whose price comes down into your budget. `
        + "Your alert settings and WhatsApp sending limits still apply."]
    : [turn.offer?.item ? "I can’t watch the price on that page or send a price alert." : "I can’t track prices or send a price alert.",
      "It keeps what you are looking for and does not watch any item’s price. Match alerts are not open yet, "
        + "so I will not message you about it."];
  return reply(`${cannot}\nI can save a private request for Neo listings:\n${describe(terms)}\n${next}\n`
    + "Nothing is saved yet. Tap Save request to check the details; it is saved only when you confirm.",
  [{ id: `saved-request:offer:${turn.offer!.id}`, title: "Save request" }]);
}

const STALE = "That option is out of date, so nothing changed. Send “my requests” to see the current ones.";

/** Returns undefined when the turn is not about saved requests. Only request errors become replies. */
export async function handleSavedRequestTurn(tx: AppDatabase, turn: Turn): Promise<SavedRequestReply | undefined> {
  const intent = savedRequestIntent(turn);
  if (!intent) return undefined;
  if (intent === "untrusted") return reply("Use the buttons above to choose. Nothing changed.", [], turn.prompt);
  try {
    const now = turn.now ?? Date.now();
    return await withHolds(tx, turn.participantId, await dispatch(tx, turn, intent, now), now);
  } catch (error) {
    if (!(error instanceof DemandRequestError)) throw error;
    return reply(error.code === "conflict" || error.code === "not_found" ? STALE : error.message);
  }
}

const PAUSED = "Your item alerts are paused, so none are sent until you send “resume my alerts”.";
const WEEKEND_DAYS = "Saturdays and Sundays (Nigeria time)";

/** What holds alerts back, so a stored choice is never described as if messages were flowing. */
async function holds(tx: AppDatabase, participantId: string, now: number) {
  const permission = await getNotificationPermission(tx, participantId, "purpose", PURPOSE);
  const paused = Boolean(permission?.pausedUntil && Date.parse(permission.pausedUntil) > now);
  const note = (paused ? `\n${PAUSED}` : "")
    + (permission?.weekendsOnly ? `\nWeekends only: alerts can go out only on ${WEEKEND_DAYS}. Send “notify me any day” to change that.` : "");
  return { granted: Boolean(permission?.granted), paused, note };
}

/** A reply that shows a chosen alert also says what holds it back, so it never reads as active. */
async function withHolds(tx: AppDatabase, participantId: string, shown: SavedRequestReply, now: number): Promise<SavedRequestReply> {
  if (!/Alerts: (?:each match|daily summary)\.|, alerts on\)|Turn on item match alerts\?/.test(shown.replyText)) return shown;
  const { paused, note } = await holds(tx, participantId, now);
  const text = paused ? shown.replyText.replaceAll(", alerts on)", ", alerts paused)") : shown.replyText;
  return note ? { ...shown, replyText: `${text}${note}` } : shown;
}

const scope = (turn: Turn) => ({ tenantId: turn.tenantId, routeBinding: turn.routeBinding });

/** Shows a draft for approval. The next typed message may add to it. */
async function review(tx: AppDatabase, turn: Turn, request: DemandRequest, now: number): Promise<SavedRequestReply> {
  const held = await openDemandReview(tx, turn.participantId,
    { ...scope(turn), action: "confirm", requestId: request.id, expectedVersion: request.version }, now);
  const missing = request.missing.map((field) => ASK[field]);
  return reply(
    // Confirming saves it silent, whatever an older draft carried.
    `Private request, not saved yet:\n${describe(request.requirements)}\nExpires ${until(request.expiresAt)}. Alerts: off.`
      + (alerting(request.requirements) ? " Confirming turns off its earlier alert choice." : "")
      + (missing.length ? `\nStill needed: ${missing[0]}.${missing.length > 1 ? " I’ll ask for the rest next." : ""}` : "\nConfirm to save it."),
    [...(missing.length ? [] : [control("confirm", held.id, "Confirm")]), control("discard", held.id, "Discard")],
    held.id,
  );
}

async function replacement(tx: AppDatabase, turn: Turn, request: DemandRequest, requirements: DemandRequirements, now: number): Promise<SavedRequestReply> {
  const held = await openDemandReview(tx, turn.participantId,
    { ...scope(turn), action: "replace", requestId: request.id, expectedVersion: request.version, requirements }, now);
  return reply(`Change to:\n${describe(requirements)}\nNow saved:\n${describe(request.requirements)}\n`
    + `${alerting(request.requirements) ? "Alerts will be off after this change. " : ""}Nothing changes until you confirm.`,
  [control("confirm", held.id, "Confirm"), control("discard", held.id, "Discard")], held.id);
}

const ASKED = {
  pause: "Pause this request?", resume: "Resume this request?", cancel: "Cancel this request?", fulfil: "Mark this request as found?",
} as const;
const DONE = { confirm: "Saved privately.", replace: "Saved privately.", pause: "Paused.", resume: "Resumed.", cancel: "Cancelled.", fulfil: "Marked found." } as const;

/** A change of state names its request and waits for confirmation. */
async function proposal(tx: AppDatabase, turn: Turn, request: DemandRequest, action: keyof typeof ASKED, now: number): Promise<SavedRequestReply> {
  const held = await openDemandReview(tx, turn.participantId,
    { ...scope(turn), action, requestId: request.id, expectedVersion: request.version }, now);
  const silences = (action === "pause" || action === "resume") && alerting(request.requirements);
  return reply(`${ASKED[action]}\n${describe(request.requirements)}\n`
    + `${silences ? "Alerts will be off after this change. " : ""}Nothing changes until you confirm.`,
  [control("confirm", held.id, "Confirm"), control("discard", held.id, "Keep")]);
}

/** A WhatsApp list holds ten rows: nine requests and the way to the rest. */
function listing(requests: DemandRequest[], kind: "page" | "pick", page: number): SavedRequestReply {
  const pages = Math.ceil(requests.length / 9);
  const current = Math.min(page, pages);
  const first = (current - 1) * 9;
  const shown = requests.slice(first, first + 9);
  return reply(
    `${kind === "pick" ? "Which request should I cancel?" : "Your saved requests:"}${pages > 1 ? ` (page ${current} of ${pages})` : ""}\n`
      + shown.map((request, index) => `${first + index + 1}. ${describe(request.requirements).slice(0, 80)} (${request.state}${alerting(request.requirements) ? ", alerts on" : ""})`).join("\n"),
    [
      ...shown.map((request, index) => kind === "pick"
        ? control("cancel", request.id, `Cancel ${first + index + 1}`, request.version)
        : control("show", request.id, `Open ${first + index + 1}`, request.version)),
      ...(pages > 1 ? [{ id: `saved-request:${kind}:${current === pages ? 1 : current + 1}`, title: current === pages ? "First page" : "More" }] : []),
    ],
  );
}

function budgetListing(requests: DemandRequest[], amountMinor: number, page: number): SavedRequestReply {
  const pages = Math.ceil(requests.length / 9);
  const current = Math.min(page, pages);
  const first = (current - 1) * 9;
  const shown = requests.slice(first, first + 9);
  return reply(
    `Which request should have a budget of at most ${naira(amountMinor)}?${pages > 1 ? ` (page ${current} of ${pages})` : ""}\n`
      + shown.map((request, index) => `${first + index + 1}. ${describe(request.requirements).slice(0, 80)} (${request.state})`).join("\n"),
    [
      ...shown.map((request, index) =>
        ({ id: `saved-request:budget:${amountMinor}:${request.id}:${request.version}`, title: `Change ${first + index + 1}` })),
      ...(pages > 1 ? [{ id: `saved-request:budget:${amountMinor}:${current === pages ? 1 : current + 1}`,
        title: current === pages ? "First page" : "More" }] : []),
    ],
  );
}

/** Shows one request with the new ceiling. Nothing changes until it is confirmed. */
async function rebudget(tx: AppDatabase, turn: Turn, request: DemandRequest, amountMinor: number, now: number): Promise<SavedRequestReply> {
  const next: DemandRequirements = { ...request.requirements, priceCeiling: { amountMinor, currency: "NGN", boundary: "at_most" } };
  if (request.state !== "draft") return await replacement(tx, turn, request, next, now);
  return await review(tx, turn, await editDemandRequest(tx, turn.participantId, request.id,
    { requirements: next, expectedVersion: request.version }, now), now);
}

const openRequests = async (tx: AppDatabase, turn: Turn, now: number) =>
  (await listDemandRequests(tx, turn.participantId, now)).filter(open);

async function answer(tx: AppDatabase, turn: Turn, now: number): Promise<SavedRequestReply> {
  const held: DemandReview | undefined = await getDemandReview(tx, turn.participantId, turn.prompt!, turn.routeBinding, now);
  if (!held) return reply("That prompt has closed, so nothing changed. Send “my requests” to see your requests.");
  if (!held.requestId) {
    return reply("Nothing was saved. Send the whole request again, starting with “Save request:”.",
      [control("discard", held.id, "Discard")], held.id);
  }
  const request = await getDemandRequest(tx, turn.participantId, held.requestId, now);
  const base = (held.action === "replace" ? held.proposal
    : held.action === "incomplete" ? (held.proposal as { requirements: DemandRequirements }).requirements
      : request.requirements) as DemandRequirements;
  const { requirements, unsupported } = parseRequestDetails(turn.body!, "detail");
  if (unsupported.length) {
    // The earlier confirmation no longer says what was asked, so it is withdrawn.
    const paused = await openDemandReview(tx, turn.participantId, {
      ...scope(turn), action: "incomplete", requestId: request.id, expectedVersion: request.version, requirements: base, unsupported,
    }, now);
    return reply(`I can’t save these conditions yet: ${unsupported.join("; ")}.\nNothing changed. Send only details I listed, or tap Discard.`,
      [control("discard", paused.id, "Discard")], paused.id);
  }
  const next = { ...base, ...requirements };
  if (request.state !== "draft") return await replacement(tx, turn, request, next, now);
  return await review(tx, turn, await editDemandRequest(tx, turn.participantId, request.id,
    { requirements: next, expectedVersion: held.expectedVersion! }, now), now);
}

/** A sentence's details, plus the question of what “around X” should mean. */
async function proposeFound(tx: AppDatabase, turn: Turn, { around, requirements, unsupported }: SearchDetails, now: number) {
  const shown = await propose(tx, turn, { requirements, unsupported }, now);
  if (!around || !shown.prompt || unsupported.length) return shown;
  const area = around.split(",")[0]!.trim();
  return { ...shown, replyText: `${shown.replyText}\nYou wrote “around ${around}”. Choose “${area} only”, “within 5km of ${area}” (any distance) or “anywhere”.` };
}

/** Keeps what was asked as a draft under review. Nothing is saved until Confirm. */
async function propose(tx: AppDatabase, turn: Turn, { requirements, unsupported }: { requirements: DemandRequirements; unsupported: string[] },
  now: number): Promise<SavedRequestReply> {
  const { participantId } = turn;
  if (unsupported.length) {
    const held = await openDemandReview(tx, participantId, { ...scope(turn), action: "incomplete", requirements, unsupported }, now);
    return reply(`I can’t save these conditions yet: ${unsupported.join("; ")}.\nNothing was saved. Send the request again without them only if that still suits you.`,
      [control("discard", held.id, "Discard")], held.id);
  }
  const { request, duplicate } = await createDemandRequest(tx, participantId, { requirements, sourceKey: turn.inboundEventId }, now);
  if (!duplicate) return await review(tx, turn, request, now);
  if (request.state !== "draft") return reply(`You already have this request.\n${summary(request)}`, actions(request));
  // The same want with a new budget or radius updates the unsaved draft, so the review shows what was just asked.
  const next = { ...request.requirements, ...requirements, notify: request.requirements.notify };
  // Stored JSON does not keep key order, so compare values.
  return await review(tx, turn, !isDeepStrictEqual(next, request.requirements)
    ? await editDemandRequest(tx, participantId, request.id, { requirements: next, expectedVersion: request.version }, now)
    : request, now);
}

const NOT_OPEN = "Match alerts are not open yet, so I will not message you about it. Send “my requests” to see what is saved.";
const OPTED_OUT = "You turned Neo’s alerts off, so I left this one off. Send “start alerts” first, then ask me again.";
const MARKETING_STOPPED = "WhatsApp has marketing messages from Neo stopped for you, and item alerts count as marketing, so I left this off.";

async function optedOut(tx: AppDatabase, participantId: string): Promise<string | undefined> {
  const preferences = await getNotificationPreferences(tx, participantId);
  return preferences.optedOut ? OPTED_OUT : preferences.marketingOptedOut ? MARKETING_STOPPED : undefined;
}

/** Says exactly what will be sent and how to stop it. Nothing is agreed until the button is tapped. */
async function disclose(tx: AppDatabase, turn: Turn, request: DemandRequest, frequency: DemandAlertChoice["frequency"],
  now: number): Promise<SavedRequestReply> {
  if (!turn.alertsAvailable) return reply(NOT_OPEN);
  const stopped = await optedOut(tx, turn.participantId);
  if (stopped) return reply(stopped);
  if (request.state !== "active") return reply(`Confirm this request first.\n${summary(request)}`, actions(request));
  const held = await openDemandReview(tx, turn.participantId,
    { ...scope(turn), action: "alerts", requestId: request.id, expectedVersion: request.version, choice: { frequency } }, now);
  return reply(`Turn on item match alerts?\n${describe(request.requirements)}\n`
    + `Neo may send you a WhatsApp message ${frequency === "each_match" ? "when a match is listed" : "with a daily summary of matches"}. Delivery is not guaranteed.\n`
    + "Send “pause my alerts”, “stop item alerts” or STOP at any time.",
  [control("allow", held.id, "Turn on alerts"), control("discard", held.id, "Not now")]);
}

/** The tap that agrees. A STOP that arrived after the disclosure has already closed its review. */
async function allow(tx: AppDatabase, turn: Turn, reviewId: string, now: number): Promise<SavedRequestReply> {
  const stopped = await optedOut(tx, turn.participantId);
  const result = await approveDemandAlert(tx, turn.participantId, reviewId, turn.routeBinding,
    { available: Boolean(turn.alertsAvailable), grantConsent: true }, now);
  if (result.status === "on") {
    const headline = (await holds(tx, turn.participantId, now)).paused ? "Your choice is saved, but alerts are paused." : "Alerts are on.";
    return reply(`${headline}\n${summary(result.request)}`, actions(result.request));
  }
  if (result.status === "opted_out") return reply(stopped ?? OPTED_OUT);
  if (result.status === "unavailable") return reply(NOT_OPEN);
  return reply("An older saved search may already alert you for this, so I left this one off.");
}

async function weekendChoice(tx: AppDatabase, turn: Turn, only: boolean, now: number): Promise<SavedRequestReply> {
  await setNotificationWeekendsOnly(tx, turn.participantId, PURPOSE, only);
  const { granted, paused } = await holds(tx, turn.participantId, now);
  const saved = only ? `Saved: item alerts are limited to ${WEEKEND_DAYS}.` : "Saved: item alerts are allowed any day.";
  return reply(saved
    + (granted ? "" : " Your item alerts are off; this does not turn them on.") + (turn.alertsAvailable ? "" : " Match alerts are not open yet.")
    + (paused ? " They are still paused until you send “resume my alerts”." : ""));
}

async function resumeOrPause(tx: AppDatabase, turn: Turn, pause: boolean): Promise<SavedRequestReply> {
  // Pausing also retires a disclosure that has not been tapped yet, with or without consent already given.
  if (pause) await closeDemandAlertReviews(tx, turn.participantId);
  const granted = (await getNotificationPermission(tx, turn.participantId, "purpose", PURPOSE))?.granted;
  if (!granted) return reply("Item alerts are not on. Send “my requests” to choose them.");
  // Held until the buyer resumes. STOP and “stop item alerts” still withdraw consent altogether.
  await setNotificationPause(tx, turn.participantId, { purpose: PURPOSE }, pause ? "9999-01-01T00:00:00.000Z" : null);
  return reply(pause ? "Item alerts are paused for all your requests. Send “resume my alerts” to turn them back on."
    : "Item alerts are back on.");
}

async function dispatch(tx: AppDatabase, turn: Turn, intent: Intent, now: number): Promise<SavedRequestReply> {
  const { participantId, routeBinding } = turn;
  if (intent === "control") {
    const budget = REBUDGET.exec(turn.controlId!);
    if (budget) {
      const [, amount, page, id, version] = budget;
      const amountMinor = Number(amount);
      if (!Number.isSafeInteger(amountMinor)) return reply(STALE);
      if (page) {
        const requests = await openRequests(tx, turn, now);
        return requests.length ? budgetListing(requests, amountMinor, Number(page)) : reply("You have no open saved requests.");
      }
      const chosen = await getDemandRequest(tx, participantId, id!, now);
      if (chosen.version !== Number(version) || !open(chosen)) return reply(STALE);
      return await rebudget(tx, turn, chosen, amountMinor, now);
    }
    const [, listKind, page, action, id, version] = CONTROL.exec(turn.controlId!)!;
    if (listKind) {
      const requests = await openRequests(tx, turn, now);
      return requests.length ? listing(requests, listKind as "page" | "pick", Number(page)) : reply("You have no open saved requests.");
    }
    if (action === "allow") return await allow(tx, turn, id!, now);
    if (action === "confirm") {
      const held = await getDemandReview(tx, participantId, id!, routeBinding, now);
      // An alert choice has its own button, which also records consent.
      if (held?.action === "alerts") return reply(STALE);
      const request = await approveDemandReview(tx, participantId, id!, routeBinding, now);
      // A paused or resumed request keeps its buttons to hand.
      const done = `${DONE[held!.action as keyof typeof DONE]}\n${summary(request)}`;
      if (held!.action === "pause" || held!.action === "resume") return reply(done, actions(request, turn.alertsAvailable));
      if (request.state !== "active" || alerting(request.requirements)) return reply(done);
      return turn.alertsAvailable ? reply(`${done}\nAlerts are separate and off until you turn them on.`, alertChoices(request))
        : reply(`${done}\n${NOT_OPEN}`);
    }
    if (action === "discard") {
      const { draftCancelled } = await discardDemandReview(tx, participantId, id!, routeBinding, now);
      return reply(draftCancelled ? "Discarded. That unsaved draft is gone." : "Discarded. Your saved requests are unchanged.");
    }
    if (action === "offer") {
      // Only the button of the search on screen: a newer search replaces the id.
      if (turn.offer?.id !== id) return reply("That search has moved on, so nothing was saved. Search again to get a new button.");
      const found = searchDetails(turn.offer.query, turn.offer.words);
      if (!found.requirements.product) return reply("Send it like this: Save request: iPhone 13, 128GB, used, Tanke only, under ₦370,000");
      return await proposeFound(tx, turn, found, now);
    }
    if (!version) return reply(STALE);
    const request = await getDemandRequest(tx, participantId, id!, now);
    if (action === "show") return reply(summary(request), actions(request, turn.alertsAvailable));
    // Turning alerts off needs no current version: a late tap still wins over an older screen.
    if (action === "silence") {
      const quiet = await silenceDemandRequest(tx, participantId, id!, turn.inboundEventId, now);
      return reply(summary(quiet), actions(quiet));
    }
    if (request.version !== Number(version) || !open(request)) return reply(STALE);
    if (action === "each" || action === "daily") {
      return await disclose(tx, turn, request, action === "each" ? "each_match" : "daily_digest", now);
    }
    if (action === "edit") {
      if (request.state === "draft") return await review(tx, turn, request, now);
      const asked = await replacement(tx, turn, request, request.requirements, now);
      return reply(`Editing:\n${describe(request.requirements)}\nReply with only the details to change, separated by commas.`,
        asked.controls.filter((item) => item.title === "Discard"), asked.prompt);
    }
    return await proposal(tx, turn, request, action as keyof typeof ASKED, now);
  }

  if (intent === "save") {
    const rest = turn.body!.trim().replace(SAVE, "").trim();
    const want = buyerWant(rest);
    if (want) return await proposeFound(tx, turn, want, now);
    const parsed = parseRequestDetails(rest, "product");
    if (!parsed.requirements.product) return reply("Send it like this: Save request: iPhone 13, 128GB, used, Tanke only, under ₦370,000");
    return await propose(tx, turn, parsed, now);
  }

  if (intent === "track-price") return trackPrice(turn);
  if (intent === "foreign-price") return reply(NAIRA_ONLY);
  if (intent === "details") return await answer(tx, turn, now);
  if (intent === "when-found") {
    if (!turn.offer) return reply("What should I look for? For example: “I’m looking for an iPhone 13 under ₦370k. Let me know when you find one.”");
    const found = searchDetails(turn.offer.query, turn.offer.words);
    if (found.requirements.product) return await proposeFound(tx, turn, found, now);
    return reply("Send it like this: Save request: iPhone 13, 128GB, used, Tanke only, under ₦370,000");
  }
  if (intent === "pause-alerts" || intent === "resume-alerts") return await resumeOrPause(tx, turn, intent === "pause-alerts");
  if (intent === "weekends" || intent === "any-day") return await weekendChoice(tx, turn, intent === "weekends", now);
  if (intent === "quiet") {
    const [, hour, minute] = QUIET.exec(turn.body!.trim())!;
    const quietFrom = (Number(hour) % 12 + 12) * 60 + Number(minute ?? 0);
    await setNotificationPreferences(tx, participantId, { quietFrom });
    const clock = (value: number) => `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}`;
    const { quietTo } = await getNotificationPreferences(tx, participantId);
    return reply(`Neo’s notifications will now wait from ${clock(quietFrom)} to ${clock(quietTo)}. Replies to your own messages still come.`);
  }

  const requests = await openRequests(tx, turn, now);
  if (!requests.length) return reply("You have no open saved requests.");
  if (intent === "each" || intent === "daily") {
    if (!turn.alertsAvailable) return reply(NOT_OPEN);
    const live = requests.filter((request) => request.state === "active");
    if (!live.length) return reply("Confirm a saved request first. Send “my requests” to see them.");
    return live.length > 1 ? listing(live, "page", 1)
      : await disclose(tx, turn, live[0]!, intent === "each" ? "each_match" : "daily_digest", now);
  }
  if (intent === "budget") {
    const amountMinor = parseNaira(BUDGET.exec(turn.body!.trim())![1]!);
    if (amountMinor === undefined) return reply("Write the amount with ₦, like “change my budget to ₦400,000”.");
    return requests.length > 1 ? budgetListing(requests, amountMinor, 1) : await rebudget(tx, turn, requests[0]!, amountMinor, now);
  }
  if (intent === "silence") {
    for (const request of requests) await silenceDemandRequest(tx, participantId, request.id, `${turn.inboundEventId}:${request.id}`, now);
    return reply("Alerts are off for your saved requests. The requests are still saved.");
  }
  if (requests.length > 1) return listing(requests, intent === "cancel" ? "pick" : "page", 1);
  const [only] = requests;
  return intent === "list" ? reply(summary(only!), actions(only!, turn.alertsAvailable)) : await proposal(tx, turn, only!, "cancel", now);
}
