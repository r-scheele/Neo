import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { WhatsAppInboundWebhookEvent as Event } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { ChatMetadata, OpenItem, SaleChange, SaleValues } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { canonicalEntryFromVerifiedRoute, isCanonicalParticipantTenant, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import { parseLocalMoney } from "../../../platform/neo-api/src/shared/local-values";
import { formatMoney } from "../../../platform/neo-api/src/shared/domain";
import { PublicationError } from "../../../platform/neo-api/src/commerce/owner-publication";
import { saveChatDraft, updateChatDraft, discardChatDraft, listChatDrafts, readChatDraft, invalidChatDraftFields, makeChatPhotoMain,
  type ChatDraftFields, type ChatDraft } from "../../../platform/neo-api/src/commerce/chat-item-draft";

type Control = NonNullable<ChatMetadata["saleCancel"]>;
export type SalePhoto = (tx: AppDatabase, input: {
  userId: string; reference: string; version: number; media: NonNullable<Event["media"]>;
}) => Promise<boolean>;
const labels = { save: "Save private draft", review: "Review listing", photo: "Add photos",
  discard: "Discard draft", keep: "Keep draft" };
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

/** Sent instead of a written reply that sounds as if an item for sale was changed. */
export const SALE_UNCHANGED = "I haven’t changed anything on your item for sale. To change a detail, send it on its own, for example “Price 330k”. If you meant something else, please ask me again.";
const AMOUNT = "(?:₦\\s*\\d|\\d[\\d,.]*\\s*(?:k|m|naira)\\b|\\d{1,3}(?:,\\d{3})+)", CHANGED = "(?:updated|changed|adjusted|revised|corrected|edited|renamed|replaced|reduced|lowered|increased|raised)";
/**
 * Whether a written reply says that an item for sale was changed. Only code changes one, so no such reply is true. It has to be about the
 * item: one of `names`, or its listing, price or another detail. `lookedUp`: the reply read something up, so it may quote a price.
 */
export function claimsSaleChange(reply: string, names: string[], lookedUp: boolean): boolean {
  const words = names.flatMap(name => name.match(/\p{L}[\p{L}\d]{2,}/gu) ?? []);
  const item = `(?:${["listing", "draft", "advert", "item", "price", ...words].join("|")})(?:['’]s)?\\b`, detail = `(?:condition|storage|battery|area|location|faults?|${item})`;
  const claims = [
    // “I’ve updated the price”, “I don change am to ₦330,000”.
    `\\bI(?:['’]ve| have| don)?(?: just| now| already| also)* (?:${CHANGED}|set|update|change|adjust|reduce|increase) (?:(?:the |your |its |this )?(?:[\\w-]+ ){0,2}${detail}|(?:it|am) (?:to|at) ${AMOUNT})`,
    // “Your iPhone is now ₦330,000”, “your listing has been updated”.
    `\\byour (?:[\\w-]+ ){0,2}${item}(?: [\\w-]+){0,3} (?:(?:is|are) now (?:set |listed |priced |going )?(?:to |at |for )?${AMOUNT}|(?:is|are|has been|have been|don)(?: now| just| already)* ${CHANGED}\\b)`,
    `\\bthe (?:new |asking )?(?:listing|draft|price) has been(?: now| just| already)* ${CHANGED}\\b`,
    ...(lookedUp ? [] : [`\\b(?:the (?:new |asking )?)?price (?:is|don be) now (?:set )?(?:to |at )?${AMOUNT}`]),
  ].map(claim => new RegExp(claim, "iu"));
  // “Done! The price is ₦330,000.”
  if (new RegExp(`^\\W*(?:all )?(?:done|sorted|updated|changed|set)\\b[^]*\\b(?:your |the )(?:[\\w-]+ ){0,2}${item}`, "iu").test(reply)) return true;
  return (reply.match(/[^.!?\n]+(?:[.!?](?!\s|$)[^.!?\n]*)*/g) ?? []).some(sentence => claims.some(claim => {
    const at = sentence.search(claim);
    return at >= 0 && !/\b(?:if|once|when|after|until|unless)\b/i.test(sentence.slice(0, at));
  }));
}

const names = { name: "Name", priceKobo: "Price", condition: "Condition", storageGB: "Storage", batteryHealthPercent: "Battery", faults: "Faults", area: "Area" };
function shown(key: keyof typeof names, fields: ChatDraftFields) {
  const value = fields[key];
  if (value === undefined) return "not set";
  return key === "priceKobo" ? formatMoney(value as number) : key === "storageGB" ? value + "GB" : key === "batteryHealthPercent" ? value + "%"
    : Array.isArray(value) ? value.join(", ") || "none" : String(value);
}
/** “Price: ₦350,000.00 to ₦330,000.00”, so a misread value is seen before it is confirmed. */
export function difference(before: ChatDraftFields, after: ChatDraftFields, part: ChatDraftFields) {
  return (Object.keys(part) as (keyof typeof names)[]).map(key => names[key] + ": " + shown(key, before) + " to " + shown(key, after)).join("\n");
}

/** The planner's values as item details: only those that are new and pass the item's own checks. `refused` names the others. */
export function saleDetails(change: SaleChange | undefined, current: ChatDraftFields): { fields: SaleValues; refused: string[] } {
  const wanted: Record<string, unknown> = { name: change?.name, priceKobo: change?.priceNaira === undefined ? undefined : Math.round(change.priceNaira * 100),
    condition: change?.condition?.toLowerCase(), storageGB: change?.storageGB, batteryHealthPercent: change?.batteryPercent, faults: change?.faults,
    area: change?.area?.replace(/,\s*/g, " ") };
  const same = (a: unknown, b: unknown) => JSON.stringify(a)?.toLowerCase() === JSON.stringify(b)?.toLowerCase();
  const given = Object.entries(wanted).filter(([key, value]) => value !== undefined && !same(value, current[key as keyof ChatDraftFields]));
  const bad = given.filter(([key, value]) => invalidChatDraftFields({ [key]: value }).length).map(([key]) => key);
  return { fields: Object.fromEntries(given.filter(([key]) => !bad.includes(key))), refused: bad.map(key => names[key as keyof typeof names].toLowerCase()) };
}

/** The details of an item not saved yet, from the messages the sender was shown. Undefined when one can no longer be read. */
export async function unsavedItem(tx: AppDatabase, sessionId: string, draft: NonNullable<Control["draft"]>): Promise<ChatDraftFields | undefined> {
  const fields: ChatDraftFields = {};
  if (!draft.sources.length) return fields;
  const rows = await tx.query<{ id: string; body: string }>("SELECT id,body FROM message_events WHERE chat_session_id=$1 AND direction='inbound' AND id=ANY($2::text[])",
    [sessionId, draft.sources]);
  for (const id of draft.sources) {
    const body = rows.find(row => row.id === id)?.body ?? "", read = draft.values?.[id];
    const part = read ?? saleFields(body) ?? saleDescription(body);
    if (!part || !valid(part)) return;
    // What the planner read is the whole new value. A typed fault is one more.
    if (read) Object.assign(fields, read); else mergeDetails(fields, part);
  }
  return fields;
}

function mergeDetails(fields: ChatDraftFields, part: ChatDraftFields) {
  if (part.faults?.length) part.faults = [...(fields.faults ?? []), ...part.faults];
  Object.assign(fields, part);
}

export function preview(f: ChatDraftFields, photos: number) {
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

/** Said when a change was asked for and none can be shown. */
export const unchangedSale = (item: string, refused: string[] = []) => "I haven’t changed anything." + leftOut(refused) + " Your item is:\n" + item
  + "\nWhat should be different?";
export const leftOut = (refused: string[]) => refused.length ? " I couldn’t use the new " + refused.join(" and ") + "." : "";

/**
 * What they are selling in this chat that can still be changed, for the planner to read: the item not saved yet and their private drafts.
 * `opened` is the saved draft this chat has open, which the planner is told. `found` is filled with what each id stands for, so the planner
 * never sees a database id.
 */
export async function openSales(tx: AppDatabase, input: { userId: string; tenantId: string; routeId: string; sessionId?: string; now: string;
  control?: Control; opened?: string; found: Map<string, { name: string; reference?: string }> }): Promise<OpenItem[]> {
  const { userId, tenantId, routeId, sessionId, control, found } = input, draft = control?.draft, items: OpenItem[] = [];
  if (draft && sessionId && !draft.reference && control.expiresAt > Date.parse(input.now) && draft.userId === userId && draft.tenantId === tenantId && draft.routeId === routeId) {
    const fields = await unsavedItem(tx, sessionId, draft);
    if (fields?.name) found.set(UNSAVED_SALE, { name: fields.name });
    if (fields?.name) items.push({ id: UNSAVED_SALE, kind: "item_for_sale", label: "an item they are selling, not saved yet: " + preview(fields, 0), waitingFor: "whether to save it as a private draft" });
  }
  for (const [index, { reference }] of (await listChatDrafts(tx, userId, tenantId)).entries()) {
    const saved = await readChatDraft(tx, userId, reference), id = "sale_draft_" + (index + 1);
    if (!saved) continue;
    found.set(id, { reference, name: saved.fields.name ?? "" });
    items.push({ id, kind: "item_for_sale", label: "a private draft of an item they are selling" + (reference === input.opened ? ", open in this chat now: " : ": ") + preview(saved.fields, saved.photoCount) });
  }
  return items;
}
export const UNSAVED_SALE = "sale_item";

type Result = { body: string; control?: Control; buttons?: { id: string; title: string }[] };
const stale = { body: "That draft is no longer current. Check My listings before making changes." };

export async function privateSale(tx: AppDatabase, input: {
  event: Event; now: string; userId: string; sessionId: string; messageId: string; entry: string;
  previous?: Control; cancel: boolean; expiresAt: number; photo?: SalePhoto;
  /** The planner read this message as a change to the item that is open and not saved yet. */
  revise?: { change?: SaleChange };
}): Promise<Result> {
  const { event, userId, entry, previous, now } = input;
  const context = canonicalEntryFromVerifiedRoute(event.channelRoute, event.fromPhoneNumber, event.eventId);
  if (!context || !await isCanonicalParticipantTenant(tx, context.tenantId)
      || (await resolveCanonicalParticipant(tx, context))?.userId !== userId) return stale;
  const state = previous?.draft;
  if (state && (state.userId !== userId || state.routeId !== event.channelRoute?.routeId || state.tenantId !== context.tenantId)) return stale;
  const action = saleAction(event, previous, now);
  const sources = state?.sources ?? [];
  const text = event.body?.trim() ?? "";
  let draft: ChatDraft | undefined;
  function reply(body: string, options: Action[], ids: string[] = [], addingPhoto = false, values = state?.values): Result {
    const token = (draft?.version ?? 0) + ":" + randomUUID();
    const control = { id: "sale:cancel:" + token, expiresAt: input.expiresAt,
      draft: { userId, routeId: event.channelRoute!.routeId, tenantId: context!.tenantId, sources: ids, actions: options,
        reference: draft?.reference, version: draft?.version, addingPhoto, ...(ids.length && values ? { values } : {}) } };
    const buttons = options.map(key => ({ id: "sale:" + key + ":" + token, title: labels[key] as string }));
    if (!options.includes("discard")) buttons.push({ id: control.id, title: "Cancel listing" });
    return { body, control, buttons };
  }
  try {
    if (!state?.reference) {
      if (input.cancel) return { body: "I’ve closed this prompt. Nothing was listed." };
      // Only what the sender was shown. Session metadata holds a value only when the planner read it, because the message alone cannot give it again.
      const fields = state ? await unsavedItem(tx, input.sessionId, state) : {};
      if (!fields) return stale;
      if (input.revise) {
        if (!fields.name) return stale;
        const { fields: wanted, refused } = saleDetails(input.revise.change, fields), after = { ...fields, ...wanted };
        if (!Object.keys(wanted).length || sources.length >= 20) return reply(unchangedSale(preview(fields, 0), refused), ["save"], sources);
        return reply(difference(fields, after, wanted) + leftOut(refused) + "\n" + preview(after, 0)
          + "\nNothing is saved yet. Save these details as a private draft for 30 days? Nothing will be published.",
          ["save"], [...sources, input.messageId], false, { ...state?.values, [input.messageId]: wanted });
      }
      if (action !== "save") {
        const part = saleFields(text) ?? saleDescription(text);
        if (!part || !valid(part) || sources.length >= 20) {
          return reply("Please send just the item details, without contact details or a street address. Nothing was saved."
            + (fields.name ? "\nSave the previous details privately? " + preview(fields, 0) : ""), fields.name ? ["save"] : [], sources);
        }
        mergeDetails(fields, part);
        if (!fields.name) return reply("What are you selling? Reply “Item: iPhone 13”, for example.", [], [...sources, input.messageId]);
        return reply(preview(fields, 0) + "\nSave these details as a private draft for 30 days? Nothing will be published.",
          ["save"], [...sources, input.messageId]);
      }
      if (!fields.name || !previous) return stale;
      draft = await saveChatDraft(tx, context, userId, { creationKey: previous.id, fields });
    } else {
      draft = await readChatDraft(tx, userId, state.reference);
      if (!draft || draft.version !== state.version) return stale;
      const target = { reference: draft.reference, version: draft.version };
      if (input.cancel) return reply("Discard this private draft for " + draft.fields.name + "? It won’t be listed.", ["discard", "keep"]);
      if (action === "discard") {
        await discardChatDraft(tx, context, userId, target);
        return { body: "Private draft discarded. Nothing was listed." };
      }
      if (action === "photo" && input.photo) return reply("Send one photo to add to your private draft.", ["review"], [], true);
      if (event.messageType === "image") {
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
          if (!fields || !valid(fields)) return reply("Nothing changed. Review the listing privately to check the details.", ["review"]);
          if (fields.faults?.length) fields.faults = [...(draft.fields.faults ?? []), ...fields.faults];
          draft = await updateChatDraft(tx, context, userId, { ...target, fields });
        }
      }
    }
    const summary = preview(draft.fields, draft.photoCount);
    const link = entry + "/items/" + encodeURIComponent(draft.reference);
    if (action === "review") return reply(summary + "\nSign in to check the full preview and finish your private draft. Nothing was listed.\n" + link, ["keep"]);
    const missing = !draft.fields.condition ? "What condition is it in?" : !draft.fields.priceKobo ? "What’s the price? Reply “Price 330k”, for example."
      : !draft.fields.area ? "Which area? Reply “Around Tanke”, for example." : draft.fields.faults ? "Review your details when you’re ready."
      : "Any faults to add before review? Reply “No faults” if there are none.";
    return reply("Private draft · " + summary + "\n" + missing, input.photo && draft.photoCount < 10 ? ["photo", "review"] : ["review"]);
  } catch (error) {
    if (error instanceof PublicationError && ["invalid", "stale", "changed_key", "unavailable"].includes(error.code)) return stale;
    throw error;
  }
}
