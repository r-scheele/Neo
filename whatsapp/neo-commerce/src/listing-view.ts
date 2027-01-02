import { randomUUID } from "node:crypto";
import { readChatDraft, updateChatDraft, invalidChatDraftFields } from "../../../platform/neo-api/src/commerce/chat-item-draft";
import type { ChatMetadata, SaleChange, SaleValues } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import { parseLocalMoney } from "../../../platform/neo-api/src/shared/local-values";
import { getPublicPersonalItem, eligibleOwner, type PersonalItemFacts } from "../../../platform/neo-api/src/commerce/personal-items";
import { PublicationError, readSubmission, type Submission } from "../../../platform/neo-api/src/commerce/owner-publication";
import { formatNaira } from "../../../platform/neo-api/src/homes/homes-costs";
import type { AppDatabase } from "../../../platform/neo-api/src/shared/db";
import { canonicalEntryFromVerifiedRoute, canonicalParticipantPhoneKeyOf, resolveCanonicalParticipant } from "../../../platform/neo-api/src/shared/identity";
import { WHATSAPP_PRESENTATION_LIMITS as L } from "../../../platform/neo-api/src/shared/presentation/limits";
import type { WhatsAppInboundWebhookEvent } from "../../../platform/neo-api/src/shared/whatsapp-contracts";
import type { PrivateReply } from "./private-presentation";
import { difference, leftOut, preview, saleDetails, unchangedSale } from "./private-sale";

// The sender's own drafts and listings. A tap or a number carries no authority: ownership is read again.

// Whole messages only, so a sentence that merely mentions an item stays with its own workflow.
const ALL = /^(?:(?:please|abeg)[, ]+)?(?:(?:can you |could you )?(?:show|see|view|list|check)(?: me)? |what(?:['’]s| is| are) )?(?:all )?my (?:personal )?(?:listings?|drafts?|items?(?: for sale)?)(?:[, ]+(?:please|abeg))?$|^what am i selling$/i;
const NUMBER = /^(?:(?:show|open)(?: me)? )?(?:listing|draft) #?([1-9]\d{0,2})$/i;
const REFERENCE = /^listing:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const back = { id: "listing:all", title: "My listings" };
/** A change for an item that was not among the ones for sale this turn, or is no longer a draft. No other item is offered in its place. */
export const ITEM_NOT_FOUND: PrivateReply = { body: "I couldn’t find the item you mean among the ones you can change here, so nothing was changed. Open it from My listings, then send the change again.", choices: [back] };
const unavailable = "I can’t show your listings here. Nothing was changed.";

type PriceState = NonNullable<ChatMetadata["listingPrice"]>;
const confirmPrice = "Confirm price";
const keepPrice = "Keep old price";
const confirmChange = "Confirm change";
const keepDetails = "Keep old details";
const onlyPrice = (fields: SaleValues) => Object.keys(fields).join() === "priceKobo";
/** A change to a saved draft that the planner read. `reference`: the draft it named. `open`: the one this chat saved last. `unsaved`: an item not saved yet is open too. */
export type AskedChange = { change?: SaleChange; reference?: string; open?: string; unsaved?: boolean };
export type ListingIntent = { view: "price"; amount: string } | { view: "confirm" | "keep"; id?: string } | { view: "all" } | { view: "item"; reference: string } | { view: "number"; number: number; title?: string };

export function listingIntent(event: WhatsAppInboundWebhookEvent, previous?: PriceState): ListingIntent | undefined {
  if (event.forwarded) return;
  const body = event.body?.trim().replace(/\s+/g, " ") ?? "";
  if (event.messageType === "interactive") {
    const action = /^listing:(confirm|keep):([a-f0-9-]+)$/.exec(body);
    if (action) return { view: action[1] === "confirm" ? "confirm" : "keep", id: action[2] };
    const reference = REFERENCE.exec(body)?.[1];
    return body === back.id ? { view: "all" } : reference ? { view: "item", reference } : undefined;
  }
  if (event.messageType !== "text") return;
  const text = body.replace(/[\s.?!]+$/, "");
  if (previous && !event.quotedMessageId) {
    const amount = /^(?:please )?(?:make|set|change|update) (?:the |its )?price (?:to )?(.+)$/i.exec(text)?.[1];
    if (amount) return { view: "price", amount };
    // The review is kept for the very next message only, so a bare “yes” or “no” there answers it.
    if (previous.review && ["yes", "confirm", confirmPrice, confirmChange].some(label => text.toLowerCase() === label.toLowerCase())) return { view: "confirm" };
    if (previous.review && ["no", keepPrice, keepDetails].some(label => text.toLowerCase() === label.toLowerCase())) return { view: "keep" };
  }
  if (ALL.test(text)) return { view: "all" };
  const number = NUMBER.exec(text)?.[1];
  if (number) return { view: "number", number: Number(number) };
  // The text fallback asks for a row's own title. It only counts if that item still has that title.
  const title = body.replace(/^[“"]|[”"]$/g, "");
  const titled = /^Listing ([1-9]\d{0,2})\. \S/.exec(title)?.[1];
  if (titled) return { view: "number", number: Number(titled), title };
}

type Row = { revision: number | null; number: number; reference: string; state: string; facts: Partial<PersonalItemFacts>; web: boolean };
type Shown = Row & { name: string; status: string; note?: string };

const clean = (value: string | undefined, fallback: string) => value?.replace(/\s+/g, " ").trim().slice(0, 80) || fallback;
const nameOf = (row: { facts: Partial<PersonalItemFacts> }) => clean(row.facts.name, "Unnamed item");
const price = (kobo: number | undefined) => kobo === undefined ? "price not set" : formatNaira(kobo);
const clip = (value: string, limit: number) => value.length <= limit ? value : value.slice(0, limit - 1).trimEnd() + "…";

/**
 * A number belongs to one item of one owner for good: it counts every item they ever saved, by the
 * time it was first recorded, so adding, selling or withdrawing one never renumbers another.
 */
function ownItems(tx: AppDatabase, userId: string, tenantId: string) {
  return tx.query<Row>(
    `WITH numbered AS (
       SELECT i.reference, row_number() OVER (ORDER BY v.recorded_at NULLS FIRST, i.reference)::int AS number
       FROM neo_personal_items i LEFT JOIN neo_personal_item_versions v ON v.reference = i.reference AND v.version = 1
       WHERE i.participant_id = $1)
     SELECT n.number, s.revision, i.reference, COALESCE(i.web_facts, i.facts) AS facts, s.id IS NOT NULL AS web,
       CASE WHEN i.state IN ('published','paused') AND i.expires_at <= clock_timestamp() THEN 'expired' ELSE i.state END AS state
     FROM numbered n JOIN neo_personal_items i ON i.reference = n.reference
       LEFT JOIN personal_web_submissions s ON s.reference = i.reference AND s.user_id = i.participant_id
     WHERE i.state IN ('draft','published','paused') AND (s.id IS NULL OR s.tenant_id = $2)
       AND (s.id IS NULL OR i.state <> 'draft' OR s.draft_until > clock_timestamp())
     ORDER BY n.number`, [userId, tenantId]);
}

const rowTitle = (number: number, name: string) => clip(`Listing ${number}. ${name}`, L.listRowTitle);

async function describe(tx: AppDatabase, userId: string, row: Row): Promise<Shown> {
  const submission: Submission | undefined = row.web ? await readSubmission(tx, userId, row.reference) : undefined;
  const review = submission?.review?.current ? submission.review : undefined;
  let status = row.state;
  if (row.state === "draft") {
    status = review?.decision === "pending" ? "waiting for staff review"
      : review?.decision === "approved" ? "approved, not public yet"
      : review?.decision === "rejected" ? "not approved by staff" : "private draft";
  } else if (row.state === "published") {
    // A published record can still be held back, so only the public reader decides what is live.
    status = await getPublicPersonalItem(tx, row.reference) ? "live" : "published, but not currently visible";
  }
  const note = review?.decision === "rejected" && review.reason ? `Staff note: ${review.reason}`
    : submission?.proposedPriceKobo ? `A new price of ${formatNaira(submission.proposedPriceKobo)} is not public yet.` : undefined;
  return { ...row, name: nameOf(row), status, note };
}

const LABELS = { name: "name", condition: "condition", area: "area", priceKobo: "price", quantity: "quantity",
  acceptsOffers: "whether you accept offers", fulfilment: "pickup or delivery", durationDays: "days to list",
  faults: "faults, even if there are none" } as const;

function detail(item: Shown, ownerEntry?: string): PrivateReply {
  const { facts } = item;
  const missing = item.state === "draft"
    ? Object.entries(LABELS).filter(([key]) => facts[key as keyof typeof LABELS] === undefined).map(([, label]) => label) : [];
  // Only a web submission has a page of its own.
  const link = item.web && ownerEntry ? `${ownerEntry}/items/${item.reference}` : undefined;
  const lines = [
    item.name,
    [price(facts.priceKobo), facts.condition, facts.area].filter(Boolean).join(" · "),
    `Status: ${item.status}`,
    facts.model && `Model: ${facts.model}`,
    facts.variant && `Variant: ${facts.variant}`,
    facts.size && `Size: ${facts.size}`,
    facts.storageGB && `Storage: ${facts.storageGB} GB`,
    facts.batteryHealthPercent !== undefined && `Battery health: ${facts.batteryHealthPercent}%`,
    facts.faults && `Faults: ${facts.faults.join(", ") || "none"}`,
    item.note,
    missing.length && `Still needed: ${missing.join(", ")}.`,
    link && `Open it: ${link}\nSign in with the same WhatsApp number if asked.`,
  ].filter(Boolean);
  return { body: lines.join("\n"), choices: [back] };
}

/** Only a confirmed, current chat draft price can be written. */
export async function listingView(tx: AppDatabase, event: WhatsAppInboundWebhookEvent, userId: string,
  ownerEntry?: string, turn?: { now: string; previous?: PriceState; next?: PriceState; saved?: { reference: string; version: number } }, asked?: AskedChange): Promise<PrivateReply | undefined> {
  const intent = asked ? { view: "change" as const } : listingIntent(event, turn?.previous);
  if (!intent) return;
  const route = event.channelRoute;
  if (!route?.enabled || route.domain !== "commerce" || route.channel !== "whatsapp") return { body: unavailable };
  const context = canonicalEntryFromVerifiedRoute(route, event.fromPhoneNumber, event.eventId);
  if (!context || !await tx.queryOne(`SELECT 1 FROM users u WHERE u.id=$1 AND u.phone_number=$2 AND ${eligibleOwner}`,
    [userId, canonicalParticipantPhoneKeyOf(event.fromPhoneNumber)]) || (await resolveCanonicalParticipant(tx, context))?.userId !== userId) {
    return { body: unavailable };
  }
  const rows = await ownItems(tx, userId, route.tenantId);

  const previous = turn?.previous;
  const now = Date.parse(turn?.now ?? "");
  const stale = { body: "Please open My listings again. Nothing was changed.", choices: [back] };
  /** Shows the new details beside the old ones. Nothing is written before the owner confirms this exact review. */
  function ask(row: Row, state: PriceState, before: SaleValues, fields: SaleValues, note = ""): PrivateReply {
    const id = randomUUID(), [yes, no] = onlyPrice(fields) ? [confirmPrice, keepPrice] : [confirmChange, keepDetails];
    turn!.next = { ...state, review: { id, fields } };
    return { body: `Listing ${row.number} · ${nameOf(row)}: ` + (onlyPrice(fields) ? `change the private draft from ${price(row.facts.priceKobo)} to ${price(fields.priceKobo)}?`
      : `change the private draft?\n${difference(before, { ...before, ...fields }, fields)}\n`) + `${note} Nothing will be published. Reply “${yes}” or “${no}”.`,
      choices: [{ id: "listing:confirm:" + id, title: yes }, { id: "listing:keep:" + id, title: no }] };
  }
  if (intent.view === "change") {
    if (!turn) return stale;
    const mine = previous && previous.userId === userId && previous.tenantId === route.tenantId && previous.routeId === route.routeId && previous.expiresAt > now ? previous : undefined;
    const drafts = rows.filter(row => row.state === "draft" && row.revision != null);
    // Read again here, because an item can be listed or removed while the planner is answering. Only the item it named can change.
    const row = drafts.find(row => row.reference === asked!.reference);
    if (asked!.reference ? !row : !drafts.length && !asked!.unsaved) return ITEM_NOT_FOUND;
    // The draft they opened, or else the one this chat saved last, or their only one. If that one is no longer a draft, no other one is open.
    const open = mine ? mine.target?.reference : asked!.open ?? (drafts.length === 1 ? drafts[0].reference : undefined);
    if (!row || row.reference !== open) {
      turn.next = mine && { ...mine, review: undefined };
      const shown = row && mine?.target && drafts.find(item => item.reference === open), others = drafts.filter(item => item !== shown).slice(0, 10);
      return { body: "I haven’t changed anything. " + (shown ? `The item open here is ${nameOf(shown)}. Open the other one first, then send the change again:`
        : "Which one?" + (others.length ? " Open it first, then send the change again:" : ""))
        + others.map(item => `\nListing ${item.number} · ${nameOf(item)}`).join("")
        + (!row && asked!.unsaved ? "\nFor the item you haven’t saved yet, send its name with the change." : ""), choices: [back] };
    }
    const draft = await readChatDraft(tx, userId, row.reference);
    if (!draft || draft.version !== row.revision || (mine?.target && mine.target.version !== row.revision)) return stale;
    const state = { userId, tenantId: route.tenantId, routeId: route.routeId, expiresAt: now + 15 * 60_000, target: { reference: row.reference, version: draft.version } };
    const { fields, refused } = saleDetails(asked!.change, draft.fields);
    if (Object.keys(fields).length) return ask(row, state, draft.fields, fields, leftOut(refused));
    turn.next = state;
    return { body: unchangedSale(preview(draft.fields, draft.photoCount), refused), choices: [back] };
  }
  if (intent.view === "price" || intent.view === "confirm" || intent.view === "keep") {
    if (!turn || !previous || previous.userId !== userId || previous.tenantId !== route.tenantId
      || previous.routeId !== route.routeId || previous.expiresAt <= now) return stale;
    const { target, review } = previous;
    if (!target) return { body: "Which listing? Open a private draft by number, then send the price again.", choices: [back] };
    const row = rows.find(r => r.reference === target.reference && r.revision === target.version);
    const draft = row && await readChatDraft(tx, userId, target.reference);
    if (!row || !draft || draft.version !== target.version) return stale;
    if (intent.view === "price") {
      const parsed = parseLocalMoney(intent.amount, { declaredCurrency: true });
      const priceKobo = parsed.ok && parsed.value.qualifier === "exact" && !parsed.value.period ? parsed.value.minorUnits : undefined;
      if (!priceKobo || invalidChatDraftFields({ priceKobo }).length) {
        turn.next = { ...previous, review: undefined };
        return { body: "Please send one price, for example “Set the price to ₦370,000”." };
      }
      return ask(row, previous, draft.fields, { priceKobo });
    }
    if (!review?.fields || (intent.id && intent.id !== review.id)) return stale;
    if (intent.view === "keep") return { body: onlyPrice(review.fields) ? "Kept the old price. Nothing was changed." : "Kept the old details. Nothing was changed." };
    try {
      const { version } = await updateChatDraft(tx, context, userId, { ...target, fields: review.fields });
      turn.saved = { reference: target.reference, version };
    } catch (error) {
      if (error instanceof PublicationError && ["stale", "unavailable"].includes(error.code)) return stale;
      throw error;
    }
    return { body: onlyPrice(review.fields) ? `Updated ${nameOf(row)} to ${price(review.fields.priceKobo)}. Your draft is still private.`
      : `Updated your private draft: ${preview({ ...draft.fields, ...review.fields }, draft.photoCount)}. It is still private.`, choices: [back] };
  }
  function remember(row?: Row) {
    if (!turn) return;
    turn.next = { userId, tenantId: route!.tenantId, routeId: route!.routeId, expiresAt: now + 15 * 60_000,
      target: row?.state === "draft" && row.revision != null ? { reference: row.reference, version: row.revision } : undefined };
  }
  if (intent.view === "item" || intent.view === "number") {
    const row = rows.find(row => intent.view === "number" ? row.number === intent.number : row.reference === intent.reference);
    if (intent.view === "number" && intent.title !== undefined && (!row || rowTitle(row.number, nameOf(row)) !== intent.title)) return;
    if (row) remember(row);
    return row ? detail(await describe(tx, userId, row), ownerEntry)
      : { body: "I can’t find that one among your listings. Nothing was changed.", choices: [back] };
  }
  if (!rows.length) {
    return { body: "I don’t have a saved draft or listing for you." + (ownerEntry ? `\nYou can add one here: ${ownerEntry}` : "") };
  }
  remember(rows.length === 1 ? rows[0] : undefined);
  const first = Math.max(0, rows.length - L.listRows);
  const shown: Shown[] = [];
  for (const row of rows.slice(first)) shown.push(await describe(tx, userId, row));
  const older = first ? `\n${first} older not shown${ownerEntry ? `: ${ownerEntry}` : "."}` : "";
  // Names are shortened until the whole message fits the list surface; the rows carry them too.
  let body = "";
  for (const width of [80, 40, 24, 12]) {
    const lines = shown.map(item => `${item.number}. ${clip(item.name, width)} · ${price(item.facts.priceKobo)} · ${item.status}`);
    body = `Your listings and drafts (${rows.length}). Choose one, or type “listing ${shown[0]!.number}”.\n${lines.join("\n")}${older}`;
    if (body.length <= L.body) break;
  }
  return {
    body,
    choices: shown.map(item => ({ id: `listing:${item.reference}`, title: rowTitle(item.number, item.name),
      description: clip(`${price(item.facts.priceKobo)} · ${item.status}`, L.listRowDescription) })),
  };
}
