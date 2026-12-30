import { createHash } from "node:crypto";
import { isCapabilityAction } from "../platform/domain-capability-contract";
import type { WhatsAppInteractiveMessage, WhatsAppOutboundMessagePayload } from "../whatsapp-contracts";
import type { DeliveryEligibility } from "./delivery-eligibility";
import { assertValidInteraction, PresentationValidationError } from "./interaction";
import type { Interaction, InteractionChoice, InteractionScope, InteractionTrustedLink } from "./interaction";
import { LIST_PAGE_CONTENT_ROWS, SEE_MORE_LABEL, WHATSAPP_PRESENTATION_LIMITS as L } from "./limits";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES, selectPresentation } from "./selector";
import type { FlowEligibility, PresentationRouteCapabilities, SelectionDecision, SelectionReason } from "./selector";

export type PresentationOrigin = "conversational" | "notification";

export type RenderPresentationOptions = Readonly<{
  /** Authoritative delivery eligibility from the owning programme (#515). */
  deliveryEligibility: DeliveryEligibility;
  /** Opaque, caller-minted offer id (bounded; must not contain private data). */
  offerId: string;
  /** ISO instant for `issuedAt` and expiry bookkeeping. */
  now: string;
  /** Where the offer originates; notification taps are never superseded by later offers. */
  origin?: PresentationOrigin;
  /** Caller-minted Flow token; required to render a `flow` component. */
  flowToken?: string;
  /** Declared published Flow support; when supplied, an unsupported Flow falls back to text. */
  flowEligibility?: FlowEligibility;
  /** "How to continue" copy for the flow delivery-failure fallback; required for `flow`. */
  flowFailureText?: string;
  listButtonText?: string;
  seeMoreLabel?: string;
  offset?: number;
}>;

export type PresentationControlBinding =
  | { kind: "choice"; controlId: string; choiceIndex: number }
  | { kind: "see_more"; controlId: string; nextOffset: number };

/** Serializable record the caller stores in existing conversation state to resolve a later reply. */
export type PresentationOffer = Readonly<{
  offerId: string;
  issuedAt: string;
  version: string;
  purpose: string;
  scope: InteractionScope;
  origin: PresentationOrigin;
  expiresAt?: string;
  interaction: Interaction;
  controls: readonly PresentationControlBinding[];
  /** Choice indices that a typed reply may resolve against this round (numbered list / controls). */
  resolvableChoices: readonly number[];
  /** Rendered "See more" label, so a custom label still resolves when typed. */
  seeMoreLabel?: string;
  pagination?: Readonly<{ offset: number; pageSize: number; total: number }>;
}>;

export type RenderPresentationResult =
  | { status: "rendered"; payload: WhatsAppOutboundMessagePayload; continuationPayloads: readonly WhatsAppOutboundMessagePayload[]; deliveryFailureFallback?: WhatsAppOutboundMessagePayload; offer: PresentationOffer; decision: SelectionDecision }
  | { status: "blocked"; reasonCode: string; decision: SelectionDecision }
  | { status: "failed"; decision: SelectionDecision };

/** Truncates prose (not labels) without splitting a surrogate pair. */
function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let cut = Math.max(0, maxLength - 3);
  if (cut > 0 && isHighSurrogate(value.charCodeAt(cut - 1)) && isLowSurrogate(value.charCodeAt(cut))) cut -= 1;
  return `${value.slice(0, cut).trimEnd()}...`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function truncateOptional(value: string | undefined, maxLength: number): string | undefined {
  return value === undefined || value === "" ? undefined : truncate(value, maxLength);
}

/** Canonical JSON with sorted keys, so a control-id digest is stable across key order. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

/** Opaque control id bound to the offer, the subject version, the choice key, and the action. */
function choiceControlId(offerId: string, index: number, version: string, choice: InteractionChoice): string {
  const digest = createHash("sha256").update(`${version}\u0000${choice.key}\u0000${choice.action.id}\u0000${stableStringify(choice.action.args)}`).digest("hex").slice(0, 12);
  return `${offerId}.${index}.${digest}`;
}

function seeMoreControlId(offerId: string, nextOffset: number): string {
  return `${offerId}.see_more.${nextOffset}`;
}

/**
 * Reads the offer id back out of a control id, so the caller can load the exact offer a
 * notification tap belongs to. Handles choice ids (`<offerId>.<index>.<digest>`) and
 * "See more" ids (`<offerId>.see_more.<offset>`).
 */
export function offerIdFromControlId(controlId: string): string | undefined {
  const choice = /^(.*)\.(\d{1,})\.([0-9a-f]{12})$/.exec(controlId);
  if (choice) return choice[1];
  const seeMore = /^(.*)\.see_more\.(\d{1,})$/.exec(controlId);
  if (seeMore) return seeMore[1];
  return undefined;
}

/** Strict truncate that never exceeds `maxLength` (no lone-surrogate split). */
function truncateStrict(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return value.slice(0, maxLength);
  let cut = maxLength - 3;
  if (cut > 0 && isHighSurrogate(value.charCodeAt(cut - 1)) && isLowSurrogate(value.charCodeAt(cut))) cut -= 1;
  return `${value.slice(0, cut).trimEnd()}...`;
}

/** Appends a trusted link, reserving room so the URL is always whole; undefined when it cannot fit. */
function appendWholeLink(body: string, trustedLink: InteractionTrustedLink, limit: number): string | undefined {
  const linkText = `${trustedLink.buttonText}: ${trustedLink.url}`;
  const separator = "\n\n";
  if (linkText.length + separator.length > limit) return undefined;
  const room = limit - linkText.length - separator.length;
  const prefix = room > 0 ? truncateStrict(body, room) : "";
  return `${prefix}${separator}${linkText}`;
}

function failedDecision(reason: SelectionReason, total: number): RenderPresentationResult {
  return { status: "failed", decision: { component: "failed", reason, candidates: [], total, paginated: false } };
}

function validateTemplateParameter(text: string, label: string): void {
  if (typeof text !== "string" || text.trim() === "" || /[\n\r\t]/.test(text) || / {4,}/.test(text) || text.length > 1024) {
    throw new PresentationValidationError("invalid_template", `${label} must be a non-empty string without newlines/tabs/4+ spaces and at most 1024 characters.`);
  }
}

/** Full text body, preserving header, footer, descriptions and any trusted link. */
function composedTextBody(interaction: Interaction): string {
  const parts: string[] = [];
  if (interaction.headerText !== undefined && interaction.headerText !== "") parts.push(interaction.headerText);
  parts.push(interaction.body);
  if (interaction.choices.length > 0) {
    const numbered = interaction.choices.map((choice, index) => {
      const description = choice.description?.trim();
      const line = `${index + 1}. ${choice.label}${description ? ` — ${description}` : ""}`;
      return isCapabilityAction(choice.effect) ? `${line} — reply "${choice.label}"` : line;
    }).join("\n");
    parts.push(numbered);
  }
  if (interaction.trustedLink !== undefined) parts.push(`${interaction.trustedLink.buttonText}: ${interaction.trustedLink.url}`);
  if (interaction.footer !== undefined && interaction.footer !== "") parts.push(interaction.footer);
  return parts.join("\n\n");
}

/** Short summary body (header, body, footer) without the link; the link is appended whole. */
function summaryBodyWithoutLink(interaction: Interaction): string {
  const parts: string[] = [];
  if (interaction.headerText !== undefined && interaction.headerText !== "") parts.push(interaction.headerText);
  parts.push(interaction.body);
  if (interaction.footer !== undefined && interaction.footer !== "") parts.push(interaction.footer);
  return parts.join("\n\n");
}

/** Splits a long text body into pages <= limit, preferring newline boundaries. */
function splitTextPages(body: string, limit: number): string[] {
  if (body.length <= limit) return [body];
  const pages: string[] = [];
  let remaining = body;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf("\n", limit);
    if (cut <= 0) {
      cut = limit;
      if (isHighSurrogate(remaining.charCodeAt(cut - 1)) && isLowSurrogate(remaining.charCodeAt(cut))) cut -= 1;
    }
    pages.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining !== "") pages.push(remaining);
  return pages;
}

function textPayload(body: string): WhatsAppOutboundMessagePayload {
  return { messageType: "text", body };
}

function defaultListButtonText(value: string | undefined): string {
  const text = (value ?? "Choose").trim();
  return text === "" ? "Choose" : text;
}

function buildOffer(
  interaction: Interaction,
  options: RenderPresentationOptions,
  controls: PresentationControlBinding[],
  decision: SelectionDecision,
  origin: PresentationOrigin,
): PresentationOffer {
  const resolvableChoices = (decision.reason === "numbered_text_fallback" || decision.reason === "flow_text_fallback" || decision.reason === "body_too_long")
    ? interaction.choices.map((_, index) => index)
    : controls.filter((control) => control.kind === "choice").map((control) => control.choiceIndex);
  const seeMoreLabel = decision.paginated ? truncate(options.seeMoreLabel ?? SEE_MORE_LABEL, L.listRowTitle) : undefined;
  return {
    offerId: options.offerId,
    issuedAt: options.now,
    version: interaction.version,
    purpose: interaction.purpose,
    scope: interaction.scope,
    origin,
    ...(interaction.expiresAt !== undefined ? { expiresAt: interaction.expiresAt } : {}),
    interaction,
    controls,
    resolvableChoices,
    ...(seeMoreLabel ? { seeMoreLabel } : {}),
    ...(decision.paginated ? { pagination: { offset: decision.candidates[0] ?? 0, pageSize: LIST_PAGE_CONTENT_ROWS, total: decision.total } } : {}),
  };
}

export function renderPresentation(
  interaction: Interaction,
  capabilities: PresentationRouteCapabilities = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES,
  options: RenderPresentationOptions,
): RenderPresentationResult {
  assertValidInteraction(interaction);
  if (typeof options.offerId !== "string" || options.offerId.trim() === "" || options.offerId.length > L.offerId) {
    throw new PresentationValidationError("invalid_offer_id", "offerId must be a non-empty string of at most 64 characters.");
  }

  const decision = selectPresentation(interaction, capabilities, {
    deliveryEligibility: options.deliveryEligibility,
    offset: options.offset,
    flowToken: options.flowToken,
    flowEligibility: options.flowEligibility,
    flowFailureText: options.flowFailureText,
  });

  if (decision.component === "blocked") return { status: "blocked", reasonCode: decision.blockedReasonCode!, decision };
  if (decision.component === "failed") return { status: "failed", decision };

  const origin: PresentationOrigin = options.origin ?? (options.deliveryEligibility.mode === "template" ? "notification" : "conversational");

  if (decision.component === "template") {
    return renderTemplate(interaction, options, decision, origin);
  }

  const offset = decision.candidates[0] ?? 0;
  const controls: PresentationControlBinding[] = [];
  let interactive: WhatsAppInteractiveMessage | undefined;
  let deliveryFailureFallback: WhatsAppOutboundMessagePayload | undefined;

  if (decision.component === "buttons") {
    const body = interaction.trustedLink !== undefined
      ? appendWholeLink(interaction.body, interaction.trustedLink, L.body)
      : truncate(interaction.body, L.body);
    if (body === undefined) return failedDecision("link_does_not_fit", interaction.choices.length);
    interactive = {
      type: "button",
      body,
      ...(truncateOptional(interaction.headerText, L.header) ? { headerText: truncateOptional(interaction.headerText, L.header) } : {}),
      ...(truncateOptional(interaction.footer, L.footer) ? { footerText: truncateOptional(interaction.footer, L.footer) } : {}),
      buttons: decision.candidates.map((choiceIndex) => {
        const choice = interaction.choices[choiceIndex]!;
        const controlId = choiceControlId(options.offerId, choiceIndex, interaction.version, choice);
        controls.push({ kind: "choice", controlId, choiceIndex });
        return { id: controlId, title: choice.label };
      }),
    };
  } else if (decision.component === "list") {
    const rows = decision.candidates.map((choiceIndex) => {
      const choice = interaction.choices[choiceIndex]!;
      const controlId = choiceControlId(options.offerId, choiceIndex, interaction.version, choice);
      controls.push({ kind: "choice", controlId, choiceIndex });
      const description = choice.description === undefined || choice.description.trim() === "" ? undefined : truncate(choice.description, L.listRowDescription);
      return { id: controlId, title: choice.label, ...(description ? { description } : {}) };
    });
    const hasMore = decision.paginated && offset + decision.candidates.length < decision.total;
    if (hasMore) {
      const nextOffset = offset + decision.candidates.length;
      const controlId = seeMoreControlId(options.offerId, nextOffset);
      controls.push({ kind: "see_more", controlId, nextOffset });
      rows.push({ id: controlId, title: truncate(options.seeMoreLabel ?? SEE_MORE_LABEL, L.listRowTitle) });
    }
    const listBody = interaction.trustedLink !== undefined
      ? appendWholeLink(interaction.body, interaction.trustedLink, L.listBody)
      : truncate(interaction.body, L.listBody);
    if (listBody === undefined) return failedDecision("link_does_not_fit", interaction.choices.length);
    interactive = {
      type: "list",
      body: listBody,
      ...(truncateOptional(interaction.headerText, L.header) ? { headerText: truncateOptional(interaction.headerText, L.header) } : {}),
      ...(truncateOptional(interaction.footer, L.footer) ? { footerText: truncateOptional(interaction.footer, L.footer) } : {}),
      buttonText: truncate(defaultListButtonText(options.listButtonText), L.listButton),
      sections: [{ rows }],
    };
  } else if (decision.component === "cta_url") {
    // A CTA tap sends no webhook callback, so the engine mints no resolvable control.
    const trustedLink = interaction.trustedLink!;
    interactive = {
      type: "cta_url",
      body: truncate(interaction.body, L.body),
      ...(truncateOptional(interaction.headerText, L.header) ? { headerText: truncateOptional(interaction.headerText, L.header) } : {}),
      ...(truncateOptional(interaction.footer, L.footer) ? { footerText: truncateOptional(interaction.footer, L.footer) } : {}),
      buttonText: truncate(trustedLink.buttonText, L.buttonTitle),
      url: trustedLink.url,
    };
  } else if (decision.component === "flow") {
    const flow = interaction.publishedFlowReference!;
    if (options.flowFailureText === undefined || options.flowFailureText.trim() === "") {
      throw new PresentationValidationError("missing_flow_failure_text", "A Flow component requires flowFailureText to tell the customer how to continue on failure.");
    }
    const flowBody = interaction.trustedLink !== undefined
      ? appendWholeLink(interaction.body, interaction.trustedLink, L.body)
      : truncate(interaction.body, L.body);
    if (flowBody === undefined) return failedDecision("link_does_not_fit", interaction.choices.length);
    interactive = {
      type: "flow",
      body: flowBody,
      ...(truncateOptional(interaction.headerText, L.header) ? { headerText: truncateOptional(interaction.headerText, L.header) } : {}),
      ...(truncateOptional(interaction.footer, L.footer) ? { footerText: truncateOptional(interaction.footer, L.footer) } : {}),
      buttonText: truncate(flow.buttonText, L.flowCta),
      flowId: flow.flowId,
      flowToken: options.flowToken!,
      screen: flow.screen,
      ...(flow.flowAction ? { flowAction: flow.flowAction } : {}),
    };
    deliveryFailureFallback = textPayload(truncate(options.flowFailureText, L.textBody));
  }

  const offer = buildOffer(interaction, options, controls, decision, origin);

  if (interactive !== undefined) {
    return {
      status: "rendered",
      payload: { messageType: "interactive", interactive },
      continuationPayloads: [],
      ...(deliveryFailureFallback ? { deliveryFailureFallback } : {}),
      offer,
      decision,
    };
  }

  // A summary-with-link is exactly one message; a numbered text fallback paginates at the 4096 limit.
  if (decision.reason === "summary_with_link") {
    const body = appendWholeLink(summaryBodyWithoutLink(interaction), interaction.trustedLink!, L.textBody);
    if (body === undefined) return failedDecision("link_does_not_fit", interaction.choices.length);
    return { status: "rendered", payload: textPayload(body), continuationPayloads: [], offer, decision };
  }
  // A Flow that fell back to plain text with no link must still say how to continue.
  const flowOnly = interaction.publishedFlowReference !== undefined && interaction.choices.length === 0 && interaction.trustedLink === undefined;
  const body = flowOnly ? `${composedTextBody(interaction)}\n\n${options.flowFailureText}` : composedTextBody(interaction);
  const pages = splitTextPages(body, L.textBody);
  const [payload, ...continuationPayloads] = pages.map(textPayload);
  return { status: "rendered", payload: payload!, continuationPayloads, offer, decision };
}

function renderTemplate(
  interaction: Interaction,
  options: RenderPresentationOptions,
  decision: SelectionDecision,
  origin: PresentationOrigin,
): RenderPresentationResult {
  const eligibility = options.deliveryEligibility;
  if (eligibility.mode !== "template") throw new Error("unreachable");
  const template = eligibility.template;
  if (template.name.trim() === "" || template.languageCode.trim() === "") {
    throw new PresentationValidationError("invalid_template", "A template requires a name and language code.");
  }
  if (interaction.choices.length > 0 && template.quickReplies.length === 0) {
    return failedDecision("template_has_no_quick_replies", interaction.choices.length);
  }
  // A template sends its own approved text, not this body.
  if (interaction.bodyStatesApproval === true) {
    return failedDecision("template_cannot_show_review", interaction.choices.length);
  }

  const choiceIndexByKey = new Map<string, number>();
  interaction.choices.forEach((choice, index) => choiceIndexByKey.set(choice.key, index));

  const controls: PresentationControlBinding[] = [];
  const quickReplyComponents: Record<string, unknown>[] = [];
  const seenIndexes = new Set<number>();

  if (template.urlButton !== undefined) {
    if (!Number.isInteger(template.urlButton.index) || template.urlButton.index < 0) {
      throw new PresentationValidationError("invalid_template", `Template URL button index must be a non-negative integer: ${String(template.urlButton.index)}`);
    }
    seenIndexes.add(template.urlButton.index);
  }

  const sorted = [...template.quickReplies].sort((a, b) => a.index - b.index);
  const seenChoiceKeys = new Set<string>();
  for (const quickReply of sorted) {
    if (!Number.isInteger(quickReply.index) || quickReply.index < 0) {
      throw new PresentationValidationError("invalid_template", `Template quick reply index must be a non-negative integer: ${String(quickReply.index)}`);
    }
    if (seenIndexes.has(quickReply.index)) {
      throw new PresentationValidationError("invalid_template", `Duplicate template button index: ${quickReply.index}`);
    }
    seenIndexes.add(quickReply.index);
    if (seenChoiceKeys.has(quickReply.choiceKey)) {
      throw new PresentationValidationError("invalid_template", `Duplicate template quick reply choice key: ${quickReply.choiceKey}`);
    }
    seenChoiceKeys.add(quickReply.choiceKey);
    const choiceIndex = choiceIndexByKey.get(quickReply.choiceKey);
    if (choiceIndex === undefined) {
      throw new PresentationValidationError("unknown_choice_key", `Template quick reply references an unknown choice key: ${quickReply.choiceKey}`);
    }
    const choice = interaction.choices[choiceIndex]!;
    const controlId = choiceControlId(options.offerId, choiceIndex, interaction.version, choice);
    controls.push({ kind: "choice", controlId, choiceIndex });
    quickReplyComponents.push({ type: "button", sub_type: "quick_reply", index: String(quickReply.index), parameters: [{ type: "payload", payload: controlId }] });
  }

  const components: Record<string, unknown>[] = [];
  if (template.headerParameters !== undefined && template.headerParameters.length > 0) {
    template.headerParameters.forEach((text) => validateTemplateParameter(text, "Template header parameter"));
    components.push({ type: "header", parameters: template.headerParameters.map((text) => ({ type: "text", text })) });
  }
  if (template.bodyParameters.length > 0) {
    template.bodyParameters.forEach((text) => validateTemplateParameter(text, "Template body parameter"));
    components.push({ type: "body", parameters: template.bodyParameters.map((text) => ({ type: "text", text })) });
  }
  components.push(...quickReplyComponents);
  if (template.urlButton !== undefined) {
    const suffix = template.urlButton.suffix;
    if (suffix === "" || /\s/.test(suffix) || /:\/\//.test(suffix)) {
      throw new PresentationValidationError("invalid_template", "Template URL button suffix must be non-empty, have no whitespace, and not be a full URL.");
    }
    components.push({ type: "button", sub_type: "url", index: String(template.urlButton.index), parameters: [{ type: "text", text: suffix }] });
  }

  const payload: WhatsAppOutboundMessagePayload = {
    messageType: "template",
    template: { name: template.name, languageCode: template.languageCode, components },
  };
  const offer = buildOffer(interaction, options, controls, decision, origin);
  return { status: "rendered", payload, continuationPayloads: [], offer, decision };
}
