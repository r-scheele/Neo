import { createHash } from "node:crypto";

import type { ChatMetadata } from "../../../platform/neo-api/src/shared/commerce-conversation-contracts";
import type { CapabilityEffect } from "../../../platform/neo-api/src/shared/platform/domain-capability-contract";
import { isGenericActionLabel, normalizeLabel, offerIdFromControlId, renderPresentation, resolveOfferReply, type PresentationOffer } from "../../../platform/neo-api/src/shared/presentation";
import type { WhatsAppOutboundMessage } from "../../../platform/neo-api/src/shared/whatsapp-contracts";

/**
 * Some Commerce rows and buttons carry an id that names no record: a position ("2") or a bare verb ("mark_ready").
 * A tap on an old message would then act on whatever is selected by now. Those ids are swapped for engine control
 * ids, bound to this conversation, the records on screen and an expiry. A resolved tap or exact typed label is
 * handed back as the original id, so the existing parsers, reviews and confirmations are unchanged. Ids that
 * already name their record (order numbers, confirmation tokens) and static navigation are left as they are.
 */
const BOUND_REPLIES: ReadonlyArray<readonly [RegExp, CapabilityEffect]> = [
  [/^\d{1,2}$/, "read"],
  [/^(?:accept_order|payment_reminder|thank_you|fresh_stock|publish|edit details|keep as draft|use this photo|remove|continue without photo|no thanks|return help|report delay|change address|reschedule delivery|return issue: [a-z_]+|accept current prices|reorder available items|use available at current price|continue current task|continue_shop:.+)$/i, "prepare"],
  [/^(?:mark_preparing|mark_ready|request_dispatch|confirm_dispatch|complete_order|notify me|cancel return|cancel this task|close this task)$/i, "consequential"],
];

const PURPOSE = "commerce:pick";
const OFFER_ID_PREFIX = "cpick-";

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

  const labels = new Set<string>();
  const rendered = renderPresentation({
    version: "unset",
    purpose: PURPOSE,
    body: PURPOSE,
    scope: { participant: input.sessionId, workspace: "neo", goal: PURPOSE },
    expiresAt: new Date(Date.parse(input.now) + input.ttlMs).toISOString(),
    choices: bound.map((item, index) => {
      // A numbered row resolves by its number alone, so customer names and phone numbers are not copied into the offer.
      const title = item.title.replace(/\s+/g, " ").trim();
      const usable = !/^\d+$/.test(item.id) && title && !isGenericActionLabel(normalizeLabel(title)) && !labels.has(normalizeLabel(title));
      const label = usable ? title : item.id;
      labels.add(normalizeLabel(label));
      return { key: String(index), label, action: { id: PURPOSE, args: { reply: item.id } }, effect: boundEffect(item.id)! };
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

/** The records a bound choice can act on. When any of them changes, earlier choices are out of date. */
export function choiceSubjectVersion(metadata: ChatMetadata): string {
  const { sellerOrders, sellerCustomers, buyerDiscovery, buyerReturn, buyerRetention, orderTracking, productCreation } = metadata;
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

/** The original id behind a current tap, or behind a typed exact label. Positions are left to the existing parsers. */
export function resolveBoundChoice(
  offer: PresentationOffer,
  input: { sessionId: string; metadata: ChatMetadata; body: string; now: string },
): { reply: string; tapped: boolean; retire: boolean } | undefined {
  const tapped = isBoundControlId(input.body);
  const resolution = resolveOfferReply(offer, tapped ? { tappedId: input.body } : { text: input.body }, {
    participant: input.sessionId,
    workspace: "neo",
    goal: PURPOSE,
    subjectVersion: choiceSubjectVersion(input.metadata),
    currentOfferId: offer.offerId,
    now: input.now,
  });
  if (resolution.status !== "resolved" || (!tapped && resolution.by !== "label")) return undefined;
  const reply = resolution.choice.action.args.reply;
  return typeof reply === "string" ? { reply, tapped, retire: resolution.clearOffer } : undefined;
}
