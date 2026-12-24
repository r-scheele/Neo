import type { WhatsAppInteractiveMessage, WhatsAppOutboundMessagePayload } from "../whatsapp-contracts";
import { assertValidInteraction } from "./interaction";
import type { Interaction, InteractionScope } from "./interaction";
import { LIST_PAGE_CONTENT_ROWS, SEE_MORE_LABEL, WHATSAPP_PRESENTATION_LIMITS as L } from "./limits";
import { DEFAULT_PRESENTATION_ROUTE_CAPABILITIES, selectPresentation } from "./selector";
import type { PresentationRouteCapabilities, SelectionDecision } from "./selector";

export type RenderPresentationOptions = Readonly<{
  /** WhatsApp 24-hour customer service window state; required and never assumed open. */
  serviceWindowOpen: boolean;
  /** Opaque, caller-minted offer id (must not contain private data). */
  offerId: string;
  /** ISO instant for `issuedAt` and expiry bookkeeping. */
  now: string;
  /** Caller-minted Flow token; required to render a `flow` component. */
  flowToken?: string;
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
  expiresAt?: string;
  interaction: Interaction;
  controls: readonly PresentationControlBinding[];
  pagination?: Readonly<{ offset: number; pageSize: number; total: number }>;
}>;

export type RenderPresentationResult =
  | { status: "rendered"; payload: WhatsAppOutboundMessagePayload; deliveryFailureFallback?: WhatsAppOutboundMessagePayload; offer: PresentationOffer; decision: SelectionDecision }
  | { status: "deferred"; decision: SelectionDecision };

/** Truncates prose (not labels) to a limit, matching the repo's `shortText` ellipsis convention. */
function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function truncateOptional(value: string | undefined, maxLength: number): string | undefined {
  return value === undefined || value === "" ? undefined : truncate(value, maxLength);
}

/** Opaque control id bound to the offer. Carries no private data: only the offer id + kind + index. */
function controlIdFor(offerId: string, kind: "choice" | "see_more", index: number): string {
  return `${offerId}.${kind}.${index}`;
}

/** Numbered text body: the interaction body plus a 1-based list of full labels. */
function numberedTextBody(interaction: Interaction): string {
  if (interaction.choices.length === 0) return interaction.body;
  const numbered = interaction.choices.map((choice, index) => `${index + 1}. ${choice.label}`).join("\n");
  return `${interaction.body}\n\n${numbered}`;
}

function textPayload(body: string): WhatsAppOutboundMessagePayload {
  return { messageType: "text", body };
}

export function renderPresentation(
  interaction: Interaction,
  capabilities: PresentationRouteCapabilities = DEFAULT_PRESENTATION_ROUTE_CAPABILITIES,
  options: RenderPresentationOptions,
): RenderPresentationResult {
  assertValidInteraction(interaction);

  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const decision = selectPresentation(interaction, capabilities, {
    serviceWindowOpen: options.serviceWindowOpen,
    offset,
    flowToken: options.flowToken,
  });

  if (decision.component === "deferred") {
    return { status: "deferred", decision };
  }

  const controls: PresentationControlBinding[] = [];
  let interactive: WhatsAppInteractiveMessage | undefined;

  if (decision.component === "text") {
    // No native controls; the numbered text body is the message.
  } else if (decision.component === "buttons") {
    interactive = {
      type: "button",
      body: truncate(interaction.body, L.body),
      ...(truncateOptional(interaction.headerText, L.header) ? { headerText: truncateOptional(interaction.headerText, L.header) } : {}),
      ...(truncateOptional(interaction.footer, L.footer) ? { footerText: truncateOptional(interaction.footer, L.footer) } : {}),
      buttons: decision.candidates.map((choiceIndex) => {
        const choice = interaction.choices[choiceIndex]!;
        const controlId = controlIdFor(options.offerId, "choice", choiceIndex);
        controls.push({ kind: "choice", controlId, choiceIndex });
        return { id: controlId, title: choice.label };
      }),
    };
  } else if (decision.component === "list") {
    const rows = decision.candidates.map((choiceIndex) => {
      const choice = interaction.choices[choiceIndex]!;
      const controlId = controlIdFor(options.offerId, "choice", choiceIndex);
      controls.push({ kind: "choice", controlId, choiceIndex });
      const description = choice.description === undefined || choice.description.trim() === "" ? undefined : truncate(choice.description, L.listRowDescription);
      return { id: controlId, title: choice.label, ...(description ? { description } : {}) };
    });
    const hasMore = decision.paginated && offset + decision.candidates.length < decision.total;
    if (hasMore) {
      const nextOffset = offset + decision.candidates.length;
      const controlId = controlIdFor(options.offerId, "see_more", nextOffset);
      controls.push({ kind: "see_more", controlId, nextOffset });
      rows.push({ id: controlId, title: options.seeMoreLabel ?? SEE_MORE_LABEL });
    }
    interactive = {
      type: "list",
      body: truncate(interaction.body, L.listBody),
      ...(truncateOptional(interaction.headerText, L.header) ? { headerText: truncateOptional(interaction.headerText, L.header) } : {}),
      ...(truncateOptional(interaction.footer, L.footer) ? { footerText: truncateOptional(interaction.footer, L.footer) } : {}),
      buttonText: truncate(options.listButtonText ?? "Choose", L.listButton),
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
    interactive = {
      type: "flow",
      body: truncate(interaction.body, L.body),
      ...(truncateOptional(interaction.headerText, L.header) ? { headerText: truncateOptional(interaction.headerText, L.header) } : {}),
      ...(truncateOptional(interaction.footer, L.footer) ? { footerText: truncateOptional(interaction.footer, L.footer) } : {}),
      buttonText: truncate(flow.buttonText, L.flowCta),
      flowId: flow.flowId,
      flowToken: options.flowToken!,
      screen: flow.screen,
      ...(flow.flowAction ? { flowAction: flow.flowAction } : {}),
    };
  } else {
    // Exhaustive: every component except "deferred" is handled above.
    throw new Error(`Unsupported presentation component: ${decision.component satisfies never}`);
  }

  const payload: WhatsAppOutboundMessagePayload = interactive !== undefined
    ? { messageType: "interactive", interactive }
    : textPayload(numberedTextBody(interaction));

  const offer: PresentationOffer = {
    offerId: options.offerId,
    issuedAt: options.now,
    version: interaction.version,
    purpose: interaction.purpose,
    scope: interaction.scope,
    ...(interaction.expiresAt !== undefined ? { expiresAt: interaction.expiresAt } : {}),
    interaction,
    controls,
    ...(decision.paginated ? { pagination: { offset, pageSize: LIST_PAGE_CONTENT_ROWS, total: decision.total } } : {}),
  };

  // Delivery-failure fallback is always text so choices remain visible if the interactive is rejected.
  const deliveryFailureFallback = textPayload(numberedTextBody(interaction));

  return { status: "rendered", payload, deliveryFailureFallback, offer, decision };
}
