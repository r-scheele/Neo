import { createHash } from "node:crypto";

import type { ChatMetadata } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import type { CapabilityEffect } from "../../../platform/neo-api/src/shared/platform/domain-capability-contract";
import { isGenericActionLabel, normalizeLabel, offerIdFromControlId, renderPresentation, resolveOfferReply, type PresentationOffer } from "../../../platform/neo-api/src/shared/presentation";
import { WHATSAPP_PRESENTATION_LIMITS as L } from "../../../platform/neo-api/src/shared/presentation/limits";
import type { WhatsAppOutboundMessage } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

/** The answers to whether Neo may use a photo. They are tied to the one photo it was asked about. */
export const PHOTO_ANSWER = /^photo:(?:yes|no)$/;

/**
 * Some Commerce rows and buttons carry an id that names no record: a position ("2") or a bare verb ("mark_ready").
 * A tap on an old message would then act on whatever is selected by now. Those ids are swapped for engine control
 * ids, bound to this conversation, the records on screen and an expiry. A resolved tap or exact typed label is
 * handed back as the original id, so the existing parsers, reviews and confirmations are unchanged. Ids that
 * already name their record (order numbers, confirmation tokens) and static navigation are left as they are.
 */
const BOUND_REPLIES: ReadonlyArray<readonly [RegExp, CapabilityEffect]> = [
  [/^photo:(?:Buy|Sell|Find similar|Identify item)$/, "read"],
  [PHOTO_ANSWER, "consequential"],
  [/^delivery:status:/, "read"],
  [/^delivery:cancel:/, "consequential"],
  [/^saved-request:(?:page|pick):/, "read"],
  [/^saved-request:/, "consequential"],
  [/^\d{1,2}$/, "read"],
  [/^(?:accept_order|payment_reminder|thank_you|fresh_stock|publish|edit details|keep as draft|use this photo|remove|continue without photo|no thanks|return help|report delay|change address|reschedule delivery|return issue: [a-z_]+|accept current prices|reorder available items|use available at current price|continue current task|continue_shop:.+)$/i, "prepare"],
  [/^(?:mark_preparing|mark_ready|request_dispatch|confirm_dispatch|complete_order|notify me|cancel return|cancel this task|close this task)$/i, "consequential"],
];

/** Buttons on a seller's order card. They are tied to that one order, whose status is rechecked, so they last a day. */
const ORDER_CARD_REPLY = /^(?:accept_order|mark_preparing|mark_ready|request_dispatch|confirm_dispatch|complete_order)$/i;
const ORDER_CARD_TTL_MS = 24 * 60 * 60_000;
const ORDER_VERSION = "order:";

/** Delivery and saved request controls act on a tap only: their typed titles stay ordinary words. */
export const TAP_ONLY_REPLY = /^(?:saved-request|delivery):/;

const PURPOSE = "commerce:pick";
const OFFER_ID_PREFIX = "cpick-";
/** Marks a label no one would type, used when a row's title cannot name it. */
const UNTYPED_LABEL = "~";

type Content = string | Omit<WhatsAppOutboundMessage, "toPhoneNumber">;
type Choice = { id: string; title: string };

function boundEffect(reply: string): CapabilityEffect | undefined {
  return BOUND_REPLIES.find(([pattern]) => pattern.test(reply))?.[1];
}

/** The message with its record-less ids swapped for control ids, or undefined when it has none. */
export function bindChoices<T extends Content>(content: T, input: { sessionId: string; seed: string; now: string; ttlMs: number }): { content: T; offer: PresentationOffer } | undefined {
  if (typeof content === "string") return undefined;
  const interactive = content.interactive;
  // A Flow that fails to deliver is replaced by its fallback list, so that list's rows are bound instead.
  if (interactive?.type === "flow" && content.deliveryFailureFallback) {
    const fallback = bindChoices(content.deliveryFailureFallback, input);
    return fallback && { content: { ...(content as Exclude<Content, string>), deliveryFailureFallback: fallback.content } as T, offer: fallback.offer };
  }
  if (interactive?.type !== "button" && interactive?.type !== "list") return undefined;
  const bound = (interactive.type === "button" ? interactive.buttons : interactive.sections.flatMap((section) => section.rows))
    .filter((item) => boundEffect(item.id));
  if (!bound.length) return undefined;

  // Labels only serve typed replies. A title two rows share must pick neither.
  const titles = bound.map((item) => item.title.replace(/\s+/g, " ").trim());
  const normalized = titles.map((title) => normalizeLabel(title));
  const titleLimit = interactive.type === "button" ? L.buttonTitle : L.listRowTitle;
  const ttlMs = bound.every((item) => ORDER_CARD_REPLY.test(item.id)) ? ORDER_CARD_TTL_MS : input.ttlMs;
  const rendered = renderPresentation({
    version: "unset",
    purpose: PURPOSE,
    body: PURPOSE,
    scope: { participant: input.sessionId, workspace: "neo", goal: PURPOSE },
    expiresAt: new Date(Date.parse(input.now) + ttlMs).toISOString(),
    choices: bound.map((item, index) => {
      // A numbered row resolves by its number alone, so customer names and phone numbers are not copied into the offer.
      const numbered = /^\d{1,2}$/.test(item.id);
      const title = titles[index]!;
      const usable = !numbered && title !== "" && title.length <= titleLimit && !isGenericActionLabel(normalized[index]!)
        && normalized.indexOf(normalized[index]!) === normalized.lastIndexOf(normalized[index]!);
      const label = usable ? title : numbered ? item.id : `${UNTYPED_LABEL}${createHash("sha256").update(`${index}:${item.id}`).digest("hex").slice(0, 8)}`;
      // A description keeps a short list on the list surface, whose titles may be longer than a button's.
      return { key: String(index), label, ...(interactive.type === "list" ? { description: "row" } : {}), action: { id: PURPOSE, args: { reply: item.id } }, effect: boundEffect(item.id)! };
    }),
  }, undefined, {
    deliveryEligibility: { mode: "in_session" },
    offerId: `${OFFER_ID_PREFIX}${createHash("sha256").update(`${input.sessionId}:${input.seed}`).digest("hex").slice(0, 32)}`,
    now: input.now,
  });
  if (rendered.status !== "rendered") return undefined;

  const controlIds = new Map<Choice, string>();
  for (const control of rendered.offer.controls) {
    if (control.kind === "choice") controlIds.set(bound[control.choiceIndex]!, control.controlId);
  }
  // A surface that could not give every row its own control is not bound, so it does not replace an earlier offer.
  if (controlIds.size !== bound.length) return undefined;
  const swap = <C extends Choice>(item: C): C => ({ ...item, id: controlIds.get(item) ?? item.id });
  return {
    content: {
      ...(content as Exclude<Content, string>),
      interactive: interactive.type === "button"
        ? { ...interactive, buttons: interactive.buttons.map(swap) }
        : { ...interactive, sections: interactive.sections.map((section) => ({ ...section, rows: section.rows.map(swap) })) },
    } as T,
    offer: rendered.offer,
  };
}

function isOrderCard(offer: PresentationOffer): boolean {
  return offer.interaction.choices.every((choice) => ORDER_CARD_REPLY.test(String(choice.action.args.reply)));
}

/** The records a bound choice can act on. When any of them changes, earlier choices are out of date. */
export function choiceSubjectVersion(metadata: ChatMetadata, offer: PresentationOffer): string {
  const { sellerOrders, sellerCustomers, buyerDiscovery, buyerReturn, buyerRetention, orderTracking, productCreation } = metadata;
  if (isOrderCard(offer)) return `${ORDER_VERSION}${sellerOrders?.selectedOrderId}`;
  if (offer.interaction.choices.some((choice) => PHOTO_ANSWER.test(String(choice.action.args.reply)))) {
    return `photo:${createHash("sha256").update(JSON.stringify(metadata.heldItemPhoto ?? null)).digest("hex").slice(0, 16)}`;
  }
  return createHash("sha256").update(JSON.stringify([
    sellerOrders?.selectedOrderId, sellerOrders?.orderIds,
    sellerCustomers?.selectedBuyerId, sellerCustomers?.buyerIds,
    buyerDiscovery?.query,
    buyerDiscovery?.recommendations?.map((item) => item.variantId),
    buyerDiscovery?.externalRecommendations?.map((item) => item.supplyOfferId),
    buyerDiscovery?.mixedCartRecovery?.groups.map((group) => group.storeId),
    buyerReturn?.orderId, buyerRetention?.latestOrderId, orderTracking?.orderNumber,
    productCreation?.checkpointId, productCreation?.title, productCreation?.price, productCreation?.stock, productCreation?.pendingImageUrl,
  ])).digest("hex").slice(0, 16);
}

export function isBoundControlId(body: string): boolean {
  return Boolean(offerIdFromControlId(body)?.startsWith(OFFER_ID_PREFIX));
}

/** What the customer saw on the tapped row or button. */
export function tappedLabel(offers: readonly PresentationOffer[], controlId: string): string | undefined {
  for (const offer of offers) {
    const control = offer.controls.find((item) => item.controlId === controlId);
    if (control?.kind !== "choice") continue;
    const choice = offer.interaction.choices[control.choiceIndex]!;
    return choice.label.startsWith(UNTYPED_LABEL) ? String(choice.action.args.reply) : choice.label;
  }
  return undefined;
}

/** What a customer can type to choose this control, or undefined when only a tap can. */
export function typedLabel(offer: PresentationOffer, controlId: string): string | undefined {
  const control = offer.controls.find((item) => item.controlId === controlId);
  if (control?.kind !== "choice") return undefined;
  const choice = offer.interaction.choices[control.choiceIndex]!;
  return choice.label.startsWith(UNTYPED_LABEL) || TAP_ONLY_REPLY.test(String(choice.action.args.reply)) ? undefined : choice.label;
}

export type BoundChoiceResolution =
  | { status: "resolved"; reply: string; tapped: boolean; retire: boolean; orderCard: boolean }
  | { status: "expired_order_card"; orderId: string }
  | { status: "rejected" };

/** The original id behind a current tap, or behind a typed exact label. Positions are left to the existing parsers. */
export function resolveBoundChoice(
  offer: PresentationOffer,
  input: { sessionId: string; metadata: ChatMetadata; body: string; now: string },
): BoundChoiceResolution {
  const tapped = isBoundControlId(input.body);
  const subjectVersion = choiceSubjectVersion(input.metadata, offer);
  const resolution = resolveOfferReply(offer, tapped ? { tappedId: input.body } : { text: input.body }, {
    participant: input.sessionId,
    workspace: "neo",
    goal: PURPOSE,
    subjectVersion,
    currentOfferId: offer.offerId,
    now: input.now,
  });
  // An expired order card whose order is still the selected one is answered with a fresh card.
  if (resolution.status === "rejected" && resolution.reason === "expired" && tapped && subjectVersion === offer.version
      && offer.version.startsWith(ORDER_VERSION) && offer.controls.some((control) => control.controlId === input.body)) {
    return { status: "expired_order_card", orderId: offer.version.slice(ORDER_VERSION.length) };
  }
  if (resolution.status !== "resolved" || (!tapped && resolution.by !== "label")) return { status: "rejected" };
  const reply = resolution.choice.action.args.reply;
  return typeof reply === "string" ? { status: "resolved", reply, tapped, retire: resolution.clearOffer, orderCard: isOrderCard(offer) } : { status: "rejected" };
}
