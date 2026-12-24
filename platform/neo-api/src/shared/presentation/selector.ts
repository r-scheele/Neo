import { assertValidInteraction, isProtectedPresentationEffect, normalizeLabel } from "./interaction";
import type { Interaction } from "./interaction";
import { LIST_PAGE_CONTENT_ROWS, WHATSAPP_PRESENTATION_LIMITS as L } from "./limits";

export type PresentationComponent = "text" | "buttons" | "list" | "cta_url" | "flow" | "deferred";

export type SelectionReason =
  | "no_choices"
  | "short_buttons"
  | "list_choices"
  | "cta_link_supplied"
  | "flow_supplied"
  | "numbered_text_fallback"
  | "needs_approved_template";

export type FallbackReason =
  | "duplicate_labels"
  | "overlong_label"
  | "protected_label_too_long"
  | "unsupported_surface";

export type PresentationRouteCapabilities = Readonly<{
  supportsButtons: boolean;
  supportsLists: boolean;
  supportsCtaUrl: boolean;
  supportsFlow: boolean;
}>;

export type SelectPresentationOptions = Readonly<{
  /**
   * Whether the WhatsApp 24-hour customer service window is open. Required and never
   * assumed open: outside the window every surface (including the numbered text
   * fallback) is a free-form service message and is unavailable.
   */
  serviceWindowOpen: boolean;
  /** Zero-based page offset for paginated lists. */
  offset?: number;
  /** Caller-minted Flow token; required for a `flow` component. */
  flowToken?: string;
}>;

export type SelectionDecision = Readonly<{
  component: PresentationComponent;
  reason: SelectionReason;
  /** Indices into `interaction.choices` rendered as native controls this round. */
  candidates: readonly number[];
  fallbackReason?: FallbackReason;
  total: number;
  paginated: boolean;
}>;

export const DEFAULT_PRESENTATION_ROUTE_CAPABILITIES: PresentationRouteCapabilities = Object.freeze({
  supportsButtons: true,
  supportsLists: true,
  supportsCtaUrl: true,
  supportsFlow: true,
});

function range(start: number, end: number): number[] {
  const out: number[] = [];
  for (let i = start; i < end; i++) out.push(i);
  return out;
}

export function selectPresentation(
  interaction: Interaction,
  capabilities: PresentationRouteCapabilities = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES,
  options: SelectPresentationOptions,
): SelectionDecision {
  assertValidInteraction(interaction);
  const total = interaction.choices.length;
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));

  if (!options.serviceWindowOpen) {
    return { component: "deferred", reason: "needs_approved_template", candidates: [], total, paginated: false };
  }

  if (total === 0) {
    if (interaction.publishedFlowReference !== undefined && capabilities.supportsFlow && options.flowToken !== undefined && options.flowToken !== "") {
      return { component: "flow", reason: "flow_supplied", candidates: [], total: 0, paginated: false };
    }
    if (interaction.trustedLink !== undefined && capabilities.supportsCtaUrl) {
      return { component: "cta_url", reason: "cta_link_supplied", candidates: [], total: 0, paginated: false };
    }
    return { component: "text", reason: "no_choices", candidates: [], total: 0, paginated: false };
  }

  const choices = interaction.choices;
  const labels = choices.map((choice) => normalizeLabel(choice.label));
  const hasDuplicates = new Set(labels).size !== labels.length;
  const hasDescriptions = choices.some((choice) => choice.description !== undefined && choice.description.trim() !== "");

  // Reply buttons: up to 3, short and unique labels, no descriptions.
  const buttonsEligible = total <= L.buttons
    && choices.every((choice) => choice.label.length <= L.buttonTitle)
    && !hasDescriptions
    && !hasDuplicates
    && capabilities.supportsButtons;

  if (buttonsEligible) {
    return { component: "buttons", reason: "short_buttons", candidates: range(0, total), total, paginated: false };
  }

  // List: labels up to the row-title limit; duplicate labels are allowed (rows are id-keyed).
  const listEligible = choices.every((choice) => choice.label.length <= L.listRowTitle) && capabilities.supportsLists;

  if (listEligible) {
    if (total > L.listRows) {
      const page = range(offset, Math.min(total, offset + LIST_PAGE_CONTENT_ROWS));
      return { component: "list", reason: "list_choices", candidates: page, total, paginated: true };
    }
    return { component: "list", reason: "list_choices", candidates: range(0, total), total, paginated: false };
  }

  // Numbered text fallback. The window is open here, so a service message is legal.
  const overlongProtected = choices.some((choice) => isProtectedPresentationEffect(choice.effect) && choice.label.length > L.listRowTitle);
  const overlong = choices.some((choice) => choice.label.length > L.listRowTitle);
  const fallbackReason: FallbackReason = overlongProtected
    ? "protected_label_too_long"
    : overlong
      ? "overlong_label"
      : hasDuplicates
        ? "duplicate_labels"
        : "unsupported_surface";

  return { component: "text", reason: "numbered_text_fallback", candidates: [], total, paginated: false, fallbackReason };
}
