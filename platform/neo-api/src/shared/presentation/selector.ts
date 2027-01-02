import { isCapabilityAction } from "../platform/domain-capability-contract";
import { isDeclaredFlow } from "./flow-selection";
import type { DeclaredFlow } from "./flow-selection";
import type { DeliveryEligibility } from "./delivery-eligibility";
import { assertValidInteraction } from "./interaction";
import type { Interaction } from "./interaction";
import { LIST_PAGE_CONTENT_ROWS, WHATSAPP_PRESENTATION_LIMITS as L } from "./limits";

export type PresentationComponent = "text" | "buttons" | "list" | "cta_url" | "flow" | "template" | "blocked" | "failed";

export type SelectionReason =
  | "no_choices"
  | "short_buttons"
  | "list_choices"
  | "cta_link_supplied"
  | "flow_supplied"
  | "numbered_text_fallback"
  | "flow_text_fallback"
  | "summary_with_link"
  | "template"
  | "blocked"
  | "no_way_forward"
  | "link_does_not_fit"
  | "template_has_no_quick_replies"
  | "template_cannot_show_review"
  | "body_too_long";

export type FallbackReason =
  | "overlong_label"
  | "protected_label_too_long"
  | "unsupported_surface"
  | "flow_not_declared"
  | "flow_unavailable";

/** A Flow is emitted only when the caller declares it published/supported for this context. */
export type FlowEligibility = Readonly<{
  route: string;
  environment: string;
  declared: readonly DeclaredFlow[];
}>;

export type PresentationRouteCapabilities = Readonly<{
  supportsButtons: boolean;
  supportsLists: boolean;
  supportsCtaUrl: boolean;
  supportsFlow: boolean;
}>;

export type SelectPresentationOptions = Readonly<{
  /** Authoritative delivery eligibility from the owning programme (#515). */
  deliveryEligibility: DeliveryEligibility;
  /** Zero-based page offset for paginated lists. */
  offset?: number;
  /** Caller-minted Flow token; required for a `flow` component. */
  flowToken?: string;
  /**
   * When supplied, a Flow is emitted only when declared published/supported for this
   * route+environment+purpose; otherwise the selector falls back to text. When omitted, the
   * previous `supportsFlow` + `flowToken` behaviour is preserved for backward compatibility.
   */
  flowEligibility?: FlowEligibility;
  /** "How to continue" copy; without it (or a trusted link) an ineligible Flow fails. */
  flowFailureText?: string;
}>;

export type SelectionDecision = Readonly<{
  component: PresentationComponent;
  reason: SelectionReason;
  /** Indices into `interaction.choices` rendered as native controls this round. */
  candidates: readonly number[];
  fallbackReason?: FallbackReason;
  total: number;
  paginated: boolean;
  /** Reason code when `component === "blocked"`. */
  blockedReasonCode?: string;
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

/** NaN / negative / out-of-range offsets are clamped to a valid (non-empty) start index. */
function sanitizeOffset(value: number | undefined, total: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 0;
  if (total <= 0 || n <= 0) return 0;
  return Math.min(n, total - 1);
}

/** Whether the composed body (body + a whole trusted link) fits the native component's body limit. */
function bodyFits(interaction: Interaction, limit: number): boolean {
  let length = interaction.body.length;
  if (interaction.trustedLink !== undefined) {
    // "\n\n" + `${buttonText}: ${url}` — the same whole-link text the renderer appends.
    length += 2 + interaction.trustedLink.buttonText.length + 2 + interaction.trustedLink.url.length;
  }
  return length <= limit;
}

/** Text fallback with the body-too-long reason; the renderer composes and splits the full text. */
function bodyTooLongText(total: number): SelectionDecision {
  return { component: "text", reason: "body_too_long", candidates: [], total, paginated: false };
}

/** Also used by workflows that already own their callback IDs and expiry checks. */
export function choiceSurface(choices: readonly { label: string; description?: string }[],
  capabilities = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES): "buttons" | "list" | "text" {
  if (!choices.length) return "text";
  if (capabilities.supportsButtons && choices.length <= L.buttons
    && choices.every(choice => choice.label.length <= L.buttonTitle && !choice.description?.trim())) return "buttons";
  return capabilities.supportsLists && choices.every(choice => choice.label.length <= L.listRowTitle) ? "list" : "text";
}

export function selectPresentation(
  interaction: Interaction,
  capabilities: PresentationRouteCapabilities = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES,
  options: SelectPresentationOptions,
): SelectionDecision {
  assertValidInteraction(interaction);
  const total = interaction.choices.length;
  const offset = sanitizeOffset(options.offset, total);
  const eligibility = options.deliveryEligibility;

  if (eligibility.mode === "blocked") {
    return { component: "blocked", reason: "blocked", blockedReasonCode: eligibility.reasonCode, candidates: [], total, paginated: false };
  }
  if (eligibility.mode === "template") {
    return { component: "template", reason: "template", candidates: [], total, paginated: false };
  }

  if (total === 0) {
    if (interaction.publishedFlowReference !== undefined) {
      const flowId = interaction.publishedFlowReference.flowId;
      if (options.flowEligibility !== undefined) {
        const declared = isDeclaredFlow(flowId, options.flowEligibility.declared, {
          route: options.flowEligibility.route,
          environment: options.flowEligibility.environment,
          purpose: interaction.purpose,
        });
        const usable = declared && capabilities.supportsFlow && options.flowToken !== undefined && options.flowToken !== "";
        if (usable && bodyFits(interaction, L.body)) {
          return { component: "flow", reason: "flow_supplied", candidates: [], total: 0, paginated: false };
        }
        // A trusted link is handled below. Otherwise the text must say how to continue.
        if (interaction.trustedLink === undefined) {
          if (!options.flowFailureText?.trim()) {
            return { component: "failed", reason: usable ? "body_too_long" : "no_way_forward", candidates: [], total: 0, paginated: false };
          }
          if (usable) return bodyTooLongText(0);
          const fallbackReason: FallbackReason = declared ? "flow_unavailable" : "flow_not_declared";
          return { component: "text", reason: "flow_text_fallback", candidates: [], total: 0, paginated: false, fallbackReason };
        }
      } else if (capabilities.supportsFlow && options.flowToken !== undefined && options.flowToken !== "") {
        // Legacy: no flow eligibility declaration -> the previous boolean/token behaviour.
        if (!bodyFits(interaction, L.body)) return { component: "failed", reason: "body_too_long", candidates: [], total: 0, paginated: false };
        return { component: "flow", reason: "flow_supplied", candidates: [], total: 0, paginated: false };
      }
    }
    if (interaction.trustedLink !== undefined && capabilities.supportsCtaUrl) {
      if (!bodyFits(interaction, L.body)) return bodyTooLongText(0);
      return { component: "cta_url", reason: "cta_link_supplied", candidates: [], total: 0, paginated: false };
    }
    if (interaction.trustedLink !== undefined) {
      // CTA unsupported: the trusted link is preserved in the text body.
      return { component: "text", reason: "no_choices", candidates: [], total: 0, paginated: false };
    }
    if (interaction.publishedFlowReference !== undefined) {
      // Flow was the only way forward and it cannot be rendered: do not silently drop it.
      return { component: "failed", reason: "no_way_forward", candidates: [], total: 0, paginated: false };
    }
    return { component: "text", reason: "no_choices", candidates: [], total: 0, paginated: false };
  }

  const choices = interaction.choices;
  const surface = choiceSurface(choices, capabilities);
  if (surface === "buttons") {
    if (!bodyFits(interaction, L.body)) return bodyTooLongText(total);
    return { component: "buttons", reason: "short_buttons", candidates: range(0, total), total, paginated: false };
  }

  // List: labels up to the row-title limit (id-keyed, so labels need not be unique).
  if (surface === "list") {
    if (!bodyFits(interaction, L.listBody)) return bodyTooLongText(total);
    if (total > L.listRows) {
      // More than one list page. Collapse to a single short summary message only when the
      // caller declares the link shows the full results (each message may be billable). Never mint a link.
      if (interaction.trustedLink?.showsFullResults === true) {
        return { component: "text", reason: "summary_with_link", candidates: [], total, paginated: false };
      }
      const page = range(offset, Math.min(total, offset + LIST_PAGE_CONTENT_ROWS));
      return { component: "list", reason: "list_choices", candidates: page, total, paginated: true };
    }
    return { component: "list", reason: "list_choices", candidates: range(0, total), total, paginated: false };
  }

  // Numbered text fallback. The window is open here, so a service message is legal.
  const overlongProtected = choices.some((choice) => isCapabilityAction(choice.effect) && choice.label.length > L.listRowTitle);
  const overlong = choices.some((choice) => choice.label.length > L.listRowTitle);
  const fallbackReason: FallbackReason = overlongProtected ? "protected_label_too_long" : overlong ? "overlong_label" : "unsupported_surface";

  return { component: "text", reason: "numbered_text_fallback", candidates: [], total, paginated: false, fallbackReason };
}
