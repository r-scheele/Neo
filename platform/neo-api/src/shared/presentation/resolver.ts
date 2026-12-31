import { isCapabilityAction } from "../platform/domain-capability-contract";
import { normalizeLabel, normalizeReplyText, RESERVED_PAGINATION_LABELS } from "./interaction";
import type { InteractionChoice } from "./interaction";
import type { PresentationOffer } from "./renderer";

export type PresentationReplyContext = Readonly<{
  participant: string;
  workspace: string;
  goal: string;
  subjectVersion: string;
  /** The id of the offer currently active for this scope; older offers are superseded. */
  currentOfferId: string;
  now: string;
}>;

export type PresentationReplyInput = Readonly<{
  tappedId?: string;
  text?: string;
}>;

export type ResolvedChoice = Readonly<{
  choiceIndex: number;
  action: InteractionChoice["action"];
  effect: InteractionChoice["effect"];
  label: string;
}>;

export type RejectionReason =
  | "expired"
  | "foreign_participant"
  | "foreign_workspace"
  | "foreign_goal"
  | "subject_version_changed"
  | "superseded"
  | "unknown_id"
  | "unrecognized"
  | "ambiguous"
  | "restricted_requires_exact";

export type PresentationResolution =
  | { status: "resolved"; choice: ResolvedChoice; by: "control_id" | "number" | "ordinal" | "label"; clearOffer: boolean }
  | { status: "paginate"; nextOffset: number }
  | { status: "rejected"; reason: RejectionReason; label?: string };

const ORDINALS: Readonly<Record<string, number>> = {
  first: 0, "1st": 0,
  second: 1, "2nd": 1,
  third: 2, "3rd": 2,
  fourth: 3, "4th": 3,
  fifth: 4, "5th": 4,
  sixth: 5, "6th": 5,
  seventh: 6, "7th": 6,
  eighth: 7, "8th": 7,
  ninth: 8, "9th": 8,
  tenth: 9, "10th": 9,
};

/** Maps a normalised reply to a 0-based position within `total`, or undefined when it is not a position. */
function positionIndex(normalized: string, total: number): { index: number; kind: "number" | "ordinal" } | undefined {
  let s = normalized.replace(/^the\s+/, "");

  const prefixedNumber = s.match(/^(?:number|option|choice|item)\s+(\d{1,3})$/);
  if (prefixedNumber) {
    const n = Number(prefixedNumber[1]);
    return n >= 1 && n <= total ? { index: n - 1, kind: "number" } : undefined;
  }
  if (/^\d{1,3}$/.test(s)) {
    const n = Number(s);
    return n >= 1 && n <= total ? { index: n - 1, kind: "number" } : undefined;
  }

  s = s.replace(/\s+(?:one|option|choice|item)$/, "");
  if (Object.hasOwn(ORDINALS, s)) {
    const index = ORDINALS[s]!;
    return index < total ? { index, kind: "ordinal" } : undefined;
  }
  return undefined;
}

function resolvedChoice(offer: PresentationOffer, choiceIndex: number, by: "control_id" | "number" | "ordinal" | "label"): PresentationResolution {
  const choice = offer.interaction.choices[choiceIndex]!;
  return {
    status: "resolved",
    choice: { choiceIndex, action: choice.action, effect: choice.effect, label: choice.label },
    by,
    clearOffer: isCapabilityAction(choice.effect),
  };
}

/**
 * Resolves a participant reply to a trusted choice. Pure and stateless: it never executes
 * or authorises the action — the caller still routes restricted choices through the existing
 * confirmation service (which also owns replay protection for effects). When a restricted
 * choice resolves, `clearOffer` is true so the caller can retire the offer.
 */
export function resolveOfferReply(
  offer: PresentationOffer,
  input: PresentationReplyInput,
  context: PresentationReplyContext,
): PresentationResolution {
  // Expiry fails closed: a missing/unparsable now, or an unparsable expiry, is expired.
  const nowMs = Date.parse(context.now);
  if (!Number.isFinite(nowMs)) return { status: "rejected", reason: "expired" };
  if (offer.expiresAt !== undefined) {
    const expiresMs = Date.parse(offer.expiresAt);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) return { status: "rejected", reason: "expired" };
  }

  if (context.participant !== offer.scope.participant) return { status: "rejected", reason: "foreign_participant" };
  if (context.workspace !== offer.scope.workspace) return { status: "rejected", reason: "foreign_workspace" };
  if (context.goal !== offer.scope.goal) return { status: "rejected", reason: "foreign_goal" };
  if (context.subjectVersion !== offer.version) return { status: "rejected", reason: "subject_version_changed" };

  const isTap = input.tappedId !== undefined && input.tappedId !== "";
  // Typed replies and taps on conversational offers are superseded by a later offer. A
  // notification-origin offer's tap self-identifies (via offerIdFromControlId) and is not.
  if ((!isTap || offer.origin === "conversational") && context.currentOfferId !== offer.offerId) {
    return { status: "rejected", reason: "superseded" };
  }

  if (isTap) {
    const binding = offer.controls.find((control) => control.controlId === input.tappedId);
    if (binding === undefined) return { status: "rejected", reason: "unknown_id" };
    if (binding.kind === "see_more") return { status: "paginate", nextOffset: binding.nextOffset };
    return resolvedChoice(offer, binding.choiceIndex, "control_id");
  }

  const text = normalizeReplyText(input.text ?? "");
  if (text === "") return { status: "rejected", reason: "unrecognized" };

  // Reserved pagination aliases (and a custom "See more" label) route to the next page.
  if (RESERVED_PAGINATION_LABELS.includes(text) || (offer.seeMoreLabel !== undefined && normalizeLabel(offer.seeMoreLabel) === text)) {
    const seeMore = offer.controls.find((control) => control.kind === "see_more");
    return seeMore ? { status: "paginate", nextOffset: seeMore.nextOffset } : { status: "rejected", reason: "unrecognized" };
  }

  const visible = [...offer.resolvableChoices];

  const labelMatches = visible.filter((choiceIndex) => normalizeLabel(offer.interaction.choices[choiceIndex]!.label) === text);
  const position = positionIndex(text, visible.length);

  // An exact label match always wins (typing "2" means the label "2", not position 2).
  if (labelMatches.length === 1) return resolvedChoice(offer, labelMatches[0]!, "label");
  if (labelMatches.length > 1) return { status: "rejected", reason: "ambiguous" };

  // Bare-number ambiguity: when the number also appears inside any choice label (any page)
  // and the position would pick a different choice, the reply is ambiguous.
  const bareNumber = /^\d{1,3}$/.exec(text)?.[0];
  if (bareNumber !== undefined && position !== undefined) {
    const positionChoice = offer.interaction.choices[visible[position.index]!]!;
    if (!labelContainsNumber(positionChoice.label, bareNumber)
        && offer.interaction.choices.some((choice) => labelContainsNumber(choice.label, bareNumber))) {
      return { status: "rejected", reason: "ambiguous" };
    }
  }

  // Positions resolve only against the visible page, numbered as the customer sees them.
  if (position !== undefined) {
    const choiceIndex = visible[position.index]!;
    const choice = offer.interaction.choices[choiceIndex]!;
    if (isCapabilityAction(choice.effect)) {
      return { status: "rejected", reason: "restricted_requires_exact", label: choice.label };
    }
    return resolvedChoice(offer, choiceIndex, position.kind);
  }

  return { status: "rejected", reason: "unrecognized" };
}

/** True when `number` appears as a standalone numeric token in a choice label. */
function labelContainsNumber(label: string, number: string): boolean {
  const tokens: string[] = label.normalize("NFC").toLowerCase().match(/\d+/g) ?? [];
  return tokens.includes(number);
}
