import { isRestrictedResolutionEffect, normalizeLabel, normalizeReplyText } from "./interaction";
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
  | { status: "resolved"; choice: ResolvedChoice; by: "control_id" | "number" | "ordinal" | "label" }
  | { status: "paginate"; nextOffset: number }
  | { status: "rejected"; reason: RejectionReason };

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

/** Maps a normalised reply to a 0-based position, or undefined when it is not a position. */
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

type ResolvedBy = "control_id" | "number" | "ordinal" | "label";

function resolvedChoice(offer: PresentationOffer, choiceIndex: number, by: ResolvedBy): PresentationResolution {
  const choice = offer.interaction.choices[choiceIndex]!;
  return {
    status: "resolved",
    choice: { choiceIndex, action: choice.action, effect: choice.effect, label: choice.label },
    by,
  };
}

/**
 * Resolves a participant reply to a trusted choice. Pure and stateless: it never executes
 * or authorises the action — the caller still routes consequential/financial choices through
 * the existing confirmation service.
 */
export function resolveOfferReply(
  offer: PresentationOffer,
  input: PresentationReplyInput,
  context: PresentationReplyContext,
): PresentationResolution {
  if (offer.expiresAt !== undefined && Date.parse(context.now) >= Date.parse(offer.expiresAt)) {
    return { status: "rejected", reason: "expired" };
  }
  if (context.participant !== offer.scope.participant) return { status: "rejected", reason: "foreign_participant" };
  if (context.workspace !== offer.scope.workspace) return { status: "rejected", reason: "foreign_workspace" };
  if (context.goal !== offer.scope.goal) return { status: "rejected", reason: "foreign_goal" };
  if (context.subjectVersion !== offer.version) return { status: "rejected", reason: "subject_version_changed" };
  if (context.currentOfferId !== offer.offerId) return { status: "rejected", reason: "superseded" };

  if (input.tappedId !== undefined && input.tappedId !== "") {
    const binding = offer.controls.find((control) => control.controlId === input.tappedId);
    if (binding === undefined) return { status: "rejected", reason: "unknown_id" };
    if (binding.kind === "see_more") return { status: "paginate", nextOffset: binding.nextOffset };
    return resolvedChoice(offer, binding.choiceIndex, "control_id");
  }

  const text = normalizeReplyText(input.text ?? "");
  if (text === "") return { status: "rejected", reason: "unrecognized" };

  // Typed number / ordinal (never allowed for restricted consequential/financial choices).
  const position = positionIndex(text, offer.interaction.choices.length);
  if (position !== undefined) {
    const choice = offer.interaction.choices[position.index]!;
    if (isRestrictedResolutionEffect(choice.effect)) {
      return { status: "rejected", reason: "restricted_requires_exact" };
    }
    return resolvedChoice(offer, position.index, position.kind);
  }

  // Exact, unambiguous label. Partial text and fuzzy matches are never guessed.
  const matches: number[] = [];
  offer.interaction.choices.forEach((choice, index) => {
    if (normalizeLabel(choice.label) === text) matches.push(index);
  });
  if (matches.length === 1) return resolvedChoice(offer, matches[0]!, "label");
  if (matches.length > 1) return { status: "rejected", reason: "ambiguous" };
  return { status: "rejected", reason: "unrecognized" };
}
