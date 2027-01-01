import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import type { WhatsAppInboundWebhookEvent as Event } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { ChatMetadata } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { canonicalEntryFromVerifiedRoute, isCanonicalParticipantTenant, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import { parseLocalMoney } from "../../../platform/neo-api/src/shared/local-values";
import { formatMoney } from "../../../platform/neo-api/src/shared/domain";
import { PublicationError } from "../../../platform/neo-api/src/commerce/owner-publication";
import { saveChatDraft, updateChatDraft, discardChatDraft, readChatDraft, invalidChatDraftFields, makeChatPhotoMain,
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

function mergeDetails(fields: ChatDraftFields, part: ChatDraftFields) {
  if (part.faults?.length) part.faults = [...(fields.faults ?? []), ...part.faults];
  Object.assign(fields, part);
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

type Result = { body: string; control?: Control; buttons?: { id: string; title: string }[] };
const stale = { body: "That draft is no longer current. Check My listings before making changes." };

export async function privateSale(tx: AppDatabase, input: {
  event: Event; now: string; userId: string; sessionId: string; messageId: string; entry: string;
  previous?: Control; cancel: boolean; expiresAt: number; photo?: SalePhoto;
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
  function reply(body: string, options: Action[], ids: string[] = [], addingPhoto = false): Result {
    const token = (draft?.version ?? 0) + ":" + randomUUID();
    const control = { id: "sale:cancel:" + token, expiresAt: input.expiresAt,
      draft: { userId, routeId: event.channelRoute!.routeId, tenantId: context!.tenantId, sources: ids, actions: options,
        reference: draft?.reference, version: draft?.version, addingPhoto } };
    const buttons = options.map(key => ({ id: "sale:" + key + ":" + token, title: labels[key] as string }));
    if (!options.includes("discard")) buttons.push({ id: control.id, title: "Cancel listing" });
    return { body, control, buttons };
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
          const part = saleFields(body) ?? saleDescription(body);
          if (!part || !valid(part)) return stale;
          mergeDetails(fields, part);
        }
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
