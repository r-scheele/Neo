import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { WhatsAppInboundWebhookEvent as Event } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { ChatMetadata, ConversationPlan, SaleChange } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { canonicalEntryFromVerifiedRoute, isCanonicalParticipantTenant, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import { parseLocalMoney } from "../../../platform/neo-api/src/shared/local-values";
import { formatMoney } from "../../../platform/neo-api/src/shared/domain";
import { PublicationError } from "../../../platform/neo-api/src/commerce/owner-publication";
import { saveChatDraft, updateChatDraft, discardChatDraft, readChatDraft, listChatDrafts, invalidChatDraftFields, makeChatPhotoMain,
  type ChatDraftFields, type ChatDraft } from "../../../platform/neo-api/src/commerce/chat-item-draft";

type Control = NonNullable<ChatMetadata["saleCancel"]>;
export type SalePhoto = (tx: AppDatabase, input: {
  userId: string; reference: string; version: number; media: NonNullable<Event["media"]>;
}) => Promise<boolean>;
const labels = { save: "Save private draft", review: "Review listing", photo: "Add photos",
  discard: "Discard draft", keep: "Keep draft", apply: "Make this change" };
type Action = keyof typeof labels;
const actions = Object.keys(labels) as Action[];
const mainPhoto = /^use the (first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth) photo as the main picture[.!]?$/i;

function amount(value: string) {
  const parsed = parseLocalMoney(value, { declaredCurrency: true });
  return parsed.ok && parsed.value.qualifier === "exact" && !parsed.value.period && parsed.value.minorUnits > 0
    ? parsed.value.minorUnits : undefined;
}

// Parse only explicit listing fields. Never treat a model number, storage or a budget as the price.
export function saleFields(body: string): ChatDraftFields | undefined {
  const text = body.trim().replace(/[.!]+$/, "").replace(/\s+/g, " ");
  const price = /^(?:actually[, ]+)?(?:make it |price (?:is |to )?)?([₦#]?\s*\d[\d,.]*\s*[km]?(?: naira)?)$/i.exec(text);
  if (price && /[₦#km]|naira|make it|price/i.test(text)) return { priceKobo: amount(price[1]) };
  const storage = /^(?:it['’]s |it is |storage (?:is )?)?(\d{1,5})\s*gb$/i.exec(text);
  if (storage) return { storageGB: Number(storage[1]) };
  const battery = /^(?:the )?battery health (?:is )?(\d{1,3})%$/i.exec(text);
  if (battery) return { batteryHealthPercent: Number(battery[1]) };
  const fault = /^(?:there['’]s |there is |fault: ?)(.+)$/i.exec(text);
  if (fault && (/^fault:/i.test(text) || /\b(?:crack|scratch|dent|damage|fault|chip|stain|tear|leak)s?\b/i.test(fault[1]))) return { faults: [fault[1]] };
  if (/^no (?:known )?faults$/i.test(text)) return { faults: [] };
  const location = /^(?:area: ?|location: ?|around )([\p{L} '-]+)(?:, *([\p{L} '-]+))?$/iu.exec(text);
  if (location) return { area: location.slice(1).filter(Boolean).join(" ") };
  const condition = /^(?:it['’]s |it is )?(?:fairly )?(used|new|refurbished)$/i.exec(text);
  if (condition) return { condition: condition[1].toLowerCase() as ChatDraftFields["condition"] };
  const start = /^(?:(?:please |abeg )?(?:i (?:want to |wanna |wan )?sell|sell|help me sell) (?:my |an? )?|item: ?)(.+)$/i.exec(text);
  if (!start) return;
  let rest = start[1];
  if (/^(?:phone|item|product)$/i.test(rest)) return;
  const fields: ChatDraftFields = {};
  const place = /\s+(?:around|in|near) ([\p{L} '-]+)(?:, *([\p{L} '-]+))?$/iu.exec(rest);
  if (place) {
    fields.area = place.slice(1).filter(Boolean).join(" ");
    rest = rest.slice(0, place.index);
  }
  const cost = /(?:,? for |, ?)([₦#]?\s*\d[\d,.]*\s*[km]?(?: naira)?)$/i.exec(rest);
  if (cost) {
    fields.priceKobo = amount(cost[1]);
    rest = rest.slice(0, cost.index);
  }
  const parts = rest.split(/,\s*/);
  fields.name = parts.shift()!;
  for (const part of parts) {
    const detail = /^(?:\d{1,5}\s*gb|(?:fairly )?used|new|refurbished)$/i.test(part) && saleFields(part);
    if (!detail || Object.keys(detail).some(key => key in fields)) return {};
    Object.assign(fields, detail);
  }
  return fields;
}

function valid(fields: ChatDraftFields) {
  return Object.keys(fields).length > 0 && Object.values(fields).every(value => value !== undefined) && !invalidChatDraftFields(fields).length;
}

// A bare description is meaningful only after a sale prompt. Require both a
// condition and a price so an unrelated message cannot start a draft.
export function saleDescription(body: string) {
  if (!body.includes(",") || /\b(?:buy|find|show|search|rent|order)\b/i.test(body)) return;
  const fields = saleFields("Item: " + body);
  if (fields?.condition && fields.priceKobo && valid(fields)) return fields;
}

/** Names and codes of every currency but the naira, from the platform's own list. */
const FOREIGN_MONEY = new Set(Intl.supportedValuesOf("currency").filter(code => code !== "NGN").flatMap(code => {
  const name = (new Intl.DisplayNames("en", { type: "currency" }).of(code) ?? "").replace(/\(.*?\)/g, "").trim().split(/\s+/);
  return [code.toLowerCase(), ...name.filter(word => /^[A-Z]{2,}$/.test(word)).map(word => word.toLowerCase()), name.at(-1)!.toLowerCase()];
}));
/** Currency codes that are also everyday English words. They count only when written as a code. */
const ALSO_WORDS = /^(?:all|try|top|cup|mop|pen|gel|ron|bob|mad|bam|sos|won|real|account|currency|gold|silver|rights)$/;
const isForeignMoney = (word: string) => FOREIGN_MONEY.has(word.toLowerCase().replace(/s$/, "")) && (!ALSO_WORDS.test(word) || word === word.toUpperCase())
  || FOREIGN_MONEY.has(word.toLowerCase()) && word === word.toUpperCase();
const NEGATIVE = /\b(?:not|never|avoid|refrain|stop|without|no be|no (?:make|set|change|put))\b|n['’]t\b|\bdont\b/i;
/** A plain naira price is followed by nothing, by punctuation or by one of these. Any other word, such as “cfa” or “cheaper”, may change what the figure means. */
const AFTER_PRICE = /^\s*(?:$|[^\p{L}\p{N}\s]|(?:naira|ngn|only|now|for|to|from|at|on|with|and|but|or|please|pls|plz|abeg|instead|then|final|last|firm|flat|cash|net|negotiable|today|o+|oh|sha|na|be|is|as|if|because|cos|since|so|not|thanks?|asap|i|we|you|it|the|my|this|that|would|will|should)(?![\p{L}\p{N}]))/iu;
/** “Lower it 18k” is a difference. “Lower it to 330k” is a price. */
const DIFFERENCE = /\b(?:lower|reduce|drop|decrease|cut|slash|knock|shave|raise|increase|bump|add|plus|minus|remove|deduct|subtract|discount)\b(?!.*\b(?:to|at)\b)/i;

/** Whether the words around a figure make it a difference, a minus, a range or one of two choices, not the new value itself. */
function notTheValue(before: string, after: string, rest: string, lead: string) {
  return /(?<!\p{L})[\p{Pd}\u2212+][₦#]?$|[:=]\s*[\p{Pd}\u2212+]\s*[₦#]?$/u.test(before)
    || /\bby\s+(?:\S+\s+){0,3}[₦#]?$/i.test(before) || /\b(?:another|extra|additional)\s+(?:about |like |just )?[₦#]?$/i.test(before)
    || DIFFERENCE.test(lead)
    || /^\s*(?:naira\s*)?(?:off|less|more|lower|higher|cheaper|extra|up|down|discount|from (?:the|it|that))\b/i.test(after)
    || /\d[km]?[\p{Pd}/][₦#]?$/iu.test(before) || /^[\p{Pd}/]\s*[₦#]?\d/u.test(after) || /\b(?:either|between)\b/i.test(rest)
    || /\d\S*(?:\s+(?:naira|gb|percent))?,?\s+or\s+(?:\S+\s+){0,3}[₦#]?\d/i.test(rest);
}

/** Finds the proposed value in the message. A value that is not there, or is only part of a longer figure, is refused. */
export function findSaleChange(body: string, proposed: ConversationPlan["saleChange"]): SaleChange | undefined {
  const value = proposed?.value.trim();
  if (!proposed || !value) return;
  const start = body.toLowerCase().indexOf(value.toLowerCase());
  const end = start + value.length;
  if (start < 0 || body.slice(start, end).toLowerCase() !== value.toLowerCase()) return;
  if (/[\p{L}\p{N}]$/u.test(body.slice(0, start)) && /^[\p{L}\p{N}]/u.test(value)) return;
  const before = body.slice(0, start), after = body.slice(end);
  if (/\d[.,]$/.test(before) || /^(?:[\p{L}\p{N}]|[.,]\d|\s*(?:k|m|thousand|million|grand)\b)/iu.test(after)) return;
  // “1 370 000” is one figure, and “90 GB” is not a battery level.
  if (/^\d{3}\b/.test(value) && /(?:^|[^\p{L}\p{N}])\d{1,3}\s$/u.test(before) && !/[km]$/i.test(value)) return;
  const unit = /\d$/.test(value) ? /^\s*([gt]b\b|%|percent)|^\s\d{3}\b/i.exec(after) : null;
  if (unit && !(proposed.field === "storage" ? /^gb$/i : proposed.field === "battery" ? /^(?:%|percent)$/i : /^$/).test(unit[1] ?? " ")) return;
  // “Don’t make it 370k” names a value that is not wanted. “Don’t change the area. Set the price to 370k” does not.
  // A fault may be a “no” or a “not”: “no face unlock”.
  const from = [...before.matchAll(/[.!?;\n](?=\s)/g)].at(-1)?.index ?? 0;
  const rest = body.slice(from);
  // “Don’t touch the battery, but ask 345k” refuses only the first part, and “345k, not 350k” refuses only the other figure.
  const clause = before.slice(Math.max(from, [...before.matchAll(/\bbut\b/gi)].at(-1)?.index ?? 0)) + value
    + after.split(/[.!?;\n](?=\s|$)/)[0].replace(/^[\s,]*(?:and )?not\s+[₦#]?\d[\d,.]*\s*(?:k|m|gb|%|naira)?(?![\p{L}\p{N}])/iu, "");
  if (proposed.field !== "fault" && (NEGATIVE.test(clause) || /\b(?:instead of|rather than)\s+$/i.test(before))) return;
  if (["price", "storage", "battery"].includes(proposed.field) && notTheValue(before, after, rest, before.slice(from))) return;
  // Prices here are in naira.
  if (proposed.field === "price" && (/[^\P{Sc}₦]/u.test(body) || /\b(?:usd|eur|gbp|ghs|cad|dollars?|euros?|pounds?|cedis?|bucks|yuan|rand)\b/i.test(body)
    || !AFTER_PRICE.test(after) || [...(before.match(/\p{L}+/gu) ?? []).slice(-2), ...(after.match(/\p{L}+/gu) ?? []).slice(0, 2)].some(isForeignMoney))) return;
  const change = { field: proposed.field, start, end };
  const fields = changedFields(body, change);
  return fields && valid(fields) ? change : undefined;
}

function changedFields(body: string, change: SaleChange): ChatDraftFields | undefined {
  const value = body.slice(change.start, change.end).trim();
  const figure = Number((change.field === "storage" ? /^(\d{1,5})\s*(?:gb)?$/i : /^(\d{1,3})\s*(?:%|percent)?$/i).exec(value)?.[1] ?? NaN);
  switch (change.field) {
    case "name": return { name: value };
    case "area": return { area: value };
    case "fault": return { faults: /^(?:none|nothing|no(?: known)? (?:faults?|problems?|issues?))$/i.test(value) ? [] : [value] };
    case "price": return { priceKobo: amount(value) };
    case "storage": return { storageGB: Number.isNaN(figure) ? undefined : figure };
    case "battery": return { batteryHealthPercent: Number.isNaN(figure) ? undefined : figure };
    case "condition": {
      const condition = /^(?:brand[ -]?)?(new)$|^(refurbished)$|^(?:fairly |neatly |uk |foreign |nigerian )?(used)$|^(tokunbo)$/i.exec(value);
      return { condition: condition ? (condition[1] ?? condition[2] ?? "used").toLowerCase() as ChatDraftFields["condition"] : undefined };
    }
  }
}

/** Another price in the message, unless it is the one being replaced, leaves it unclear which is wanted. */
function otherPrice(body: string, change: SaleChange, current?: number) {
  const rest = body.slice(0, change.start) + " | " + body.slice(change.end);
  return [...rest.matchAll(/[₦#]?\s*\d[\d,.]*(?:\s*(?:k|m|thousand|million|naira)\b)?/giu)].some(([figure]) => {
    const kobo = amount(figure.trim().replace(/[.,]+$/, ""));
    return kobo !== undefined && (kobo >= 100_000 || /[₦#kmn]/i.test(figure)) && kobo !== current;
  });
}

/** A figure under half or over twice the price is more often a difference or a slip than the new price, whatever the words say. */
const farFrom = (kobo?: number, current?: number) => Boolean(kobo && current && (kobo * 2 < current || kobo > current * 2));

const PLAIN_WORDS = /^(?:my|the|this|that|a|an|of|for|it|its|item|listing|product|draft|one|thing|sale|brand|new|used|fairly)$/;
/** What may follow an item's name without making it another item, as “Pro” or “charger” would. */
const AFTER_NAME = /^(?:to|for|is|na|be|at|now|should|must|can|will|would|go|price|cost|costs|from|and|but|or|please|pls|abeg|in|on|with|has|have|had|get|it|that|this|which|the|my|i|we|you|so|as|if|because|instead|then|o+|sha|condition|storage|battery|faults?|area|location|name|listing|draft|item|ad|post|details?|not|no|don)$/i;
/** Whether the words that name an item could mean this one: “phone” fits “iPhone 13”. “HP laptop”, “iPhone 12” and “iPhone 13 Pro” do not. */
function namesItem(item: string | undefined, body: string, name = "", change?: SaleChange) {
  // The planner may copy only part of a name, so the word after it in the message is checked too. The new value itself is not.
  const message = body.toLowerCase(), end = change?.end ?? -1, start = change?.start ?? -1;
  for (const phrase of new Set([item?.trim().toLowerCase(), name.trim().toLowerCase()])) {
    for (let at = phrase ? message.indexOf(phrase) : -1; at >= 0; at = message.indexOf(phrase!, at + 1)) {
      const next = /^\s+([\p{L}\p{N}]+)/u.exec(body.slice(at + phrase!.length));
      const place = next ? at + phrase!.length + next[0].length - next[1].length : -1;
      if (next && !(at >= start && at < end) && !(place >= start && place < end) && !AFTER_NAME.test(next[1]) && !name.toLowerCase().split(/\s+/).includes(next[1].toLowerCase())) return false;
    }
  }
  const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const said = words(body), own = words(name);
  return words(item ?? "").filter(word => said.includes(word) && !PLAIN_WORDS.test(word))
    .every(word => own.some(part => part === word || part + "s" === word || (/^\p{L}{4,}$/u.test(word) && part.endsWith(word))));
}

/** Sent instead of a written reply that sounds as if an item for sale was changed. */
export const SALE_UNCHANGED = "I haven’t changed anything on your item for sale. To change a detail, send it on its own, for example “Price 330k”. If you meant something else, please ask me again.";
/**
 * Whether a written reply, sent to someone with an item for sale, says or suggests that the item was changed. Only code changes an
 * item, so no such reply is true. A reply that looked something up may quote a price and say “now”; one that did not has no source for it.
 */
export function claimsSaleChange(reply: string, message: string, lookedUp: boolean): boolean {
  const said = (reply.match(/[^.!?\n]+(?:[.!?](?!\s|$)[^.!?\n]*)*/g) ?? []).filter(part => !NEGATIVE.test(part) && !/\bcannot\b/i.test(part)).join(". ");
  const finished = /\b(?:done|sorted|updated|changed|adjusted|revised|corrected|edited|renamed|replaced)\b/i;
  if (lookedUp) return /^\W*(?:done|sorted|updated|changed)\b/i.test(said) || /\byour\b[^.!?]*\b(?:(?:is|are) now|(?:has|have) been)\b/i.test(said);
  const money = /₦\s*\d|\d\s*(?:k|m|naira)\b|\d{1,3}(?:,\d{3})+/i;
  if (finished.test(said) && (money.test(said) || /\b(?:price|listing|draft|item|phone|storage|battery|condition|area|location|faults?)\b/i.test(said))) return true;
  if (/\b(?:price|storage|battery|condition|area|location)\b[^.!?]{0,40}\b(?:now|set)\b|\bnow\s+(?:at\s+|for\s+)?₦/i.test(said)) return true;
  // They gave a figure, and the reply answers with an amount nobody looked up.
  return money.test(said) && /\d/.test(message) && !/\?|^\s*(?:what|how|is|are|do|does|should|which|why|when|where|who)\b/i.test(message);
}

const names = { name: "Name", priceKobo: "Price", condition: "Condition", storageGB: "Storage", batteryHealthPercent: "Battery", faults: "Faults", area: "Area" };
function shown(key: keyof typeof names, fields: ChatDraftFields) {
  const value = fields[key];
  if (value === undefined) return "not set";
  return key === "priceKobo" ? formatMoney(value as number) : key === "storageGB" ? value + "GB" : key === "batteryHealthPercent" ? value + "%"
    : Array.isArray(value) ? value.join(", ") || "none" : String(value);
}
/** “Price: ₦350,000.00 to ₦330,000.00”, so a misread value is seen before it is confirmed. */
function difference(before: ChatDraftFields, after: ChatDraftFields, part: ChatDraftFields) {
  return (Object.keys(part) as (keyof typeof names)[]).map(key => names[key] + ": " + shown(key, before) + " to " + shown(key, after)).join("\n");
}

const REOPEN_MS = 24 * 60 * 60 * 1000;
/** An item whose buttons have expired can still be changed for a day. Only a new preview can save it. */
export const saleReopens = (control: Control | undefined, now: string) =>
  Boolean(control?.draft && control.expiresAt + REOPEN_MS > Date.parse(now));

/** The item a change would be about: the one in this chat, else their only saved draft. With several, none is picked. */
export async function saleToChange(db: AppDatabase, input: { userId: string; tenantId: string; routeId: string; control?: Control; now: string }):
Promise<{ recent: boolean; control?: Control; several?: string[] } | undefined> {
  const { userId, tenantId, routeId, control, now } = input;
  const draft = control?.draft;
  if (draft && draft.userId === userId && draft.tenantId === tenantId && draft.routeId === routeId && saleReopens(control, now)
    && (draft.reference ? await readChatDraft(db, userId, draft.reference) : draft.sources.length)) return { recent: true, control };
  const saved = await listChatDrafts(db, userId, tenantId);
  if (saved.length > 1) return { recent: false, several: saved.map(item => item.name) };
  return saved.length ? { recent: false, control: { id: "", expiresAt: 0,
    draft: { userId, tenantId, routeId, sources: [], actions: [], reference: saved[0].reference, addingPhoto: false } } } : undefined;
}

function mergeDetails(fields: ChatDraftFields, part: ChatDraftFields) {
  // A fault said twice is one fault.
  if (part.faults?.length) part.faults = [...(fields.faults ?? []), ...part.faults]
    .filter((fault, index, all) => all.findIndex(other => other.toLowerCase() === fault.toLowerCase()) === index);
  Object.assign(fields, part);
}
const fits = (fields: ChatDraftFields) => !invalidChatDraftFields(fields).length;
/** Whether a later change leaves nothing of this one. */
function replaced(part: ChatDraftFields, later: ChatDraftFields[]) {
  return (Object.keys(part) as (keyof ChatDraftFields)[]).every(key => later.some(next => key in next && (key !== "faults" || !next.faults!.length
    || part.faults!.every(fault => next.faults!.some(other => other.toLowerCase() === fault.toLowerCase())) && part.faults!.length > 0)));
}

function preview(f: ChatDraftFields, photos: number) {
  return [f.name, f.storageGB && f.storageGB + "GB", f.condition, f.priceKobo && formatMoney(f.priceKobo),
    f.area, f.batteryHealthPercent !== undefined && "Battery " + f.batteryHealthPercent + "%",
    f.faults && "Faults: " + (f.faults.join(", ") || "none"), photos && photos + " photo(s)"].filter(Boolean).join(" · ");
}

export function saleAction(event: Event, control: Control | undefined, now: string) {
  if (!control?.draft || control.expiresAt <= Date.parse(now) || event.forwarded) return;
  const text = event.body?.trim() ?? "";
  return actions.find(action => control.draft!.actions.includes(action) && (event.messageType === "interactive"
    ? text === "sale:" + action + ":" + control.id.slice("sale:cancel:".length)
    : event.messageType === "text" && text.toLowerCase() === labels[action].toLowerCase()));
}

// `asked` means the sale was the last thing said. A photo or a bare “yes” answers it only then.
export function saleFollowUp(event: Event, control: Control | undefined, now: string, asked: boolean) {
  if (!control?.draft || event.forwarded || control.expiresAt <= Date.parse(now)) return false;
  const text = event.body?.trim() ?? "";
  if (saleAction(event, control, now)) return true;
  if (event.messageType === "text" && !control.paused && (saleFields(text) || mainPhoto.test(text))) return true;
  return asked && (event.messageType === "image"
    || (event.messageType === "text" && /^(?:publish|confirm|yes|review listing|add photos)[.!]?$/i.test(text)));
}

/** What Neo asks for after a draft is saved, in this order. */
const QUESTIONS = { condition: "What condition is it in?", priceKobo: "What’s the price? Reply “Price 330k”, for example.",
  area: "Which area? Reply “Around Tanke”, for example.", faults: "Any faults to add before review? Reply “No faults” if there are none." };
const nextDetail = (fields: ChatDraftFields) => (Object.keys(QUESTIONS) as (keyof typeof QUESTIONS)[]).find(key => !fields[key]);

type Result = { body: string; control?: Control; buttons?: { id: string; title: string }[] };
const stale = { body: "That draft is no longer current. Check My listings before making changes." };

function unclear(fields: ChatDraftFields, photos: number) {
  return "I haven’t changed anything. Your item is:\n" + preview(fields, photos) + "\nWhat should be different? Send the new detail, for example “Price 330k”.";
}

export async function privateSale(tx: AppDatabase, input: {
  event: Event; now: string; userId: string; sessionId: string; messageId: string; entry: string;
  previous?: Control; cancel: boolean; expiresAt: number; photo?: SalePhoto;
  /** The person asked for a change in words only the planner understood. Without `change`, the new value is not clear. */
  revise?: { change?: SaleChange; item?: string };
}): Promise<Result> {
  const { event, userId, entry, previous, now } = input;
  const context = canonicalEntryFromVerifiedRoute(event.channelRoute, event.fromPhoneNumber, event.eventId);
  if (!context || !await isCanonicalParticipantTenant(tx, context.tenantId)
      || (await resolveCanonicalParticipant(tx, context))?.userId !== userId) return stale;
  const state = previous?.draft;
  if (state && (state.userId !== userId || state.routeId !== event.channelRoute?.routeId || state.tenantId !== context.tenantId)) return stale;
  const text = event.body?.trim() ?? "";
  // “Yes” to “Make this change?” makes it.
  const action = saleAction(event, previous, now)
    ?? (state?.pending && !input.revise && !input.cancel && event.messageType === "text" && /^(?:yes|confirm)[.!]?$/i.test(text) ? "apply" : undefined);
  const sources = state?.sources ?? [];
  const change = input.revise?.change;
  const part = change && changedFields(event.body ?? "", change);
  /** Nothing is proposed when the words name another item or leave the value open. */
  const refused = (fields: ChatDraftFields, photos: number) => !namesItem(input.revise?.item, event.body ?? "", fields.name, change)
    ? "I haven’t changed anything. The item open here is " + fields.name + ". For another one, say “My listings” and open it first."
    : !change || !part || !valid(part) || (change.field === "price" && otherPrice(event.body ?? "", change, fields.priceKobo)) ? unclear(fields, photos)
    : farFrom(part.priceKobo, fields.priceKobo) && saleFields(event.body ?? "")?.priceKobo !== part.priceKobo
      ? "I haven’t changed anything. I read " + formatMoney(part.priceKobo!) + ", and the price now is " + formatMoney(fields.priceKobo!)
        + ". If that is the new full price, send “Price " + part.priceKobo! / 100 + "”." : undefined;
  let draft: ChatDraft | undefined;
  function reply(body: string, options: Action[], ids: string[] = [], addingPhoto = false, extra: Partial<NonNullable<Control["draft"]>> = {}): Result {
    const token = (draft?.version ?? 0) + ":" + randomUUID();
    const control = { id: "sale:cancel:" + token, expiresAt: input.expiresAt,
      draft: { userId, routeId: event.channelRoute!.routeId, tenantId: context!.tenantId, sources: ids, actions: options,
        reference: draft?.reference, version: draft?.version, addingPhoto, ...extra } };
    const buttons = options.map(key => ({ id: "sale:" + key + ":" + token, title: labels[key] as string }));
    if (!options.includes("discard")) buttons.push({ id: control.id, title: "Cancel listing" });
    return { body, control, buttons };
  }
  /** The details as they would be after every change asked for since the last confirmation. Undefined when one can no longer be read. */
  async function withChanges(fields: ChatDraftFields, pending: NonNullable<NonNullable<Control["draft"]>["pending"]>) {
    const rows = await tx.query<{ id: string; body: string }>("SELECT id,body FROM message_events WHERE chat_session_id=$1 AND direction='inbound' AND id=ANY($2::text[])",
      [input.sessionId, pending.map(item => item.messageId)]);
    const read: ChatDraftFields[] = [];
    for (const { messageId, change } of pending) {
      const body = messageId === input.messageId ? event.body ?? "" : rows.find(row => row.id === messageId)?.body ?? "";
      const part = change ? changedFields(body, change) : saleFields(body);
      if (!part || !valid(part)) return;
      read.push(part);
    }
    const after = { ...fields }, changed: ChatDraftFields = {};
    // Only what still counts is kept, so the list stays as short as the item has details.
    // What is shown is worked out from that list too, so confirming it saves exactly the same.
    const counts = read.map((part, index) => !replaced(part, read.slice(index + 1)));
    const kept = pending.filter((_, index) => counts[index]);
    for (const part of read.filter((_, index) => counts[index])) {
      mergeDetails(after, { ...part });
      for (const key of Object.keys(part) as (keyof ChatDraftFields)[]) Object.assign(changed, { [key]: after[key] });
    }
    return { after, changed, kept };
  }
  /** An answer that changes nothing. Changes already waiting for their answer are shown again, not dropped. */
  async function unchanged(body: string, { fields }: ChatDraft) {
    const waiting = state?.pending && await withChanges(fields, state.pending);
    return waiting ? reply(body + "\nStill waiting for your answer:\n" + difference(fields, waiting.after, waiting.changed) + "\nMake this change?",
      ["apply", "keep"], [], false, { pending: waiting.kept }) : reply(body, ["review"]);
  }
  async function ask(current: ChatDraft, change?: SaleChange) {
    const { fields, photoCount } = current;
    const next = await withChanges(fields, [...(state?.pending ?? []), { messageId: input.messageId, change }]);
    if (!next) return stale;
    if (!fits(next.after)) return unchanged(unclear(fields, photoCount), current);
    return reply("Private draft · " + preview(fields, photoCount) + "\n" + difference(fields, next.after, next.changed)
      + "\nNothing has changed yet. Make this change?", ["apply", "keep"], [], false, { pending: next.kept });
  }
  try {
    if (!state?.reference) {
      if (input.cancel) return { body: "I’ve closed this prompt. Nothing was listed." };
      const fields: ChatDraftFields = {};
      // Reconstruct only the inputs the sender saw. Do not copy private facts to session metadata.
      if (sources.length) {
        const rows = await tx.query<{ id: string; body: string }>(
          "SELECT id,body FROM message_events WHERE chat_session_id=$1 AND direction='inbound' AND id=ANY($2::text[])",
          [input.sessionId, sources]);
        for (const id of sources) {
          const body = rows.find(row => row.id === id)?.body ?? "";
          const read = state?.changes?.[id];
          const part = read ? changedFields(body, read) : saleFields(body) ?? saleDescription(body);
          if (!part || !valid(part)) return stale;
          mergeDetails(fields, part);
        }
      }
      const changes = state?.changes && { changes: state.changes };
      if (input.revise) {
        if (!fields.name) return stale;
        const refusal = refused(fields, 0) ?? (sources.length >= 20 ? unclear(fields, 0) : undefined);
        if (refusal || !change || !part) return reply(refusal ?? unclear(fields, 0), ["save"], sources, false, changes);
        const before = { ...fields };
        mergeDetails(fields, part);
        if (!fits(fields)) return reply(unclear(before, 0), ["save"], sources, false, changes);
        return reply(difference(before, fields, part) + "\n" + preview(fields, 0) + "\nNothing is saved yet. Save these details as a private draft for 30 days? Nothing will be published.",
          ["save"], [...sources, input.messageId], false, { changes: { ...state?.changes, [input.messageId]: change } });
      }
      if (action !== "save") {
        const part = saleFields(text) ?? saleDescription(text);
        if (!part || !valid(part) || sources.length >= 20) {
          return reply("Please send just the item details, without contact details or a street address. Nothing was saved."
            + (fields.name ? "\nSave the previous details privately? " + preview(fields, 0) : ""), fields.name ? ["save"] : [], sources, false, changes);
        }
        mergeDetails(fields, part);
        if (!fields.name) return reply("What are you selling? Reply “Item: iPhone 13”, for example.", [], [...sources, input.messageId], false, changes);
        return reply(preview(fields, 0) + "\nSave these details as a private draft for 30 days? Nothing will be published.",
          ["save"], [...sources, input.messageId], false, changes);
      }
      if (!fields.name || !previous) return stale;
      draft = await saveChatDraft(tx, context, userId, { creationKey: previous.id, fields });
    } else {
      draft = await readChatDraft(tx, userId, state.reference);
      // A change is shown against the draft as it is now, so an older preview does not stop it.
      if (!draft || (!input.revise && draft.version !== state.version)) return stale;
      const target = { reference: draft.reference, version: draft.version };
      if (input.revise) {
        const refusal = refused(draft.fields, draft.photoCount);
        if (refusal || !part) return await unchanged(refusal ?? unclear(draft.fields, draft.photoCount), draft);
        return await ask(draft, change);
      }
      if (input.cancel) return reply("Discard this private draft for " + draft.fields.name + "? It won’t be listed.", ["discard", "keep"]);
      if (action === "discard") {
        await discardChatDraft(tx, context, userId, target);
        return { body: "Private draft discarded. Nothing was listed." };
      }
      if (action === "photo" && input.photo) return reply("Send one photo to add to your private draft.", ["review"], [], true);
      if (action === "apply") {
        const next = state.pending && await withChanges(draft.fields, state.pending);
        if (!next) return stale;
        draft = await updateChatDraft(tx, context, userId, { ...target, fields: next.changed });
      } else if (event.messageType === "image") {
        if (!state.addingPhoto || !input.photo || !event.media || event.media.kind !== "image"
            || !await input.photo(tx, { userId, ...target, media: event.media })) {
          return reply("Photo not added. You can add photos during private review.", ["review"]);
        }
        draft = await readChatDraft(tx, userId, target.reference);
        if (!draft) return stale;
      } else if (!action) {
        const main = mainPhoto.exec(text);
        if (main) {
          const index = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"].indexOf(main[1].toLowerCase());
          if (index >= draft.photoCount) return reply("That photo isn’t in this draft. Check the photos in review.", ["review"]);
          draft = await makeChatPhotoMain(tx, context, userId, { ...target, index });
        } else {
          const fields = saleFields(text);
          if (!fields || !valid(fields)) return await unchanged("Nothing changed. Review the listing privately to check the details.", draft);
          // The detail Neo asked for is saved. Anything else is asked about first, and so is anything said while a change waits.
          const asked = nextDetail(draft.fields);
          if (state.pending || Object.keys(fields).some(key => key !== asked)) return await ask(draft);
          draft = await updateChatDraft(tx, context, userId, { ...target, fields });
        }
      }
    }
    const summary = preview(draft.fields, draft.photoCount);
    const link = entry + "/items/" + encodeURIComponent(draft.reference);
    if (action === "review") return reply(summary + "\nSign in to check the full preview and finish your private draft. Nothing was listed.\n" + link, ["keep"]);
    const detail = nextDetail(draft.fields);
    return reply("Private draft · " + summary + "\n" + (detail ? QUESTIONS[detail] : "Review your details when you’re ready."), input.photo && draft.photoCount < 10 ? ["photo", "review"] : ["review"]);
  } catch (error) {
    if (error instanceof PublicationError && ["invalid", "stale", "changed_key", "unavailable"].includes(error.code)) return stale;
    throw error;
  }
}
