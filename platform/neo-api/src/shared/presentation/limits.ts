/**
 * Single source of truth for WhatsApp message limits.
 *
 * "enforced in repo" marks limits the repository's own provider validator checks
 * (`src/shared/whatsapp-provider.ts` `validateInteractiveMessage` / `metaOutboundPayload`);
 * the rest are Meta's documented limits that this presentation layer enforces so a
 * payload is valid before it is enqueued. Reference: `docs/neo-core/0624-whatsapp-surface-research.md`.
 */
export const WHATSAPP_PRESENTATION_LIMITS = Object.freeze({
  /** Max reply buttons per button message (enforced in repo). */
  buttons: 3,
  /** Max reply-button title characters (Meta; repo media-button path also checks it). */
  buttonTitle: 20,
  /** Max reply-button id characters (Meta; repo media-button path also checks it). */
  buttonId: 256,
  /** Max list rows total, including any "See more" row (enforced in repo). */
  listRows: 10,
  /** Max list sections (enforced in repo). */
  listSections: 10,
  /** Max list-row title characters (Meta). */
  listRowTitle: 24,
  /** Max list-row description characters (Meta). */
  listRowDescription: 72,
  /** Max list-row id characters (Meta). */
  listRowId: 200,
  /** Max list button ("Choose") text characters (Meta). */
  listButton: 20,
  /** Max header text characters (Meta). */
  header: 60,
  /** Max footer text characters (Meta; repo truncates footer to 60). */
  footer: 60,
  /** Max interactive body characters for button/CTA/Flow surfaces (Meta). */
  body: 1024,
  /** Max interactive body characters for list surfaces (Meta). */
  listBody: 4096,
  /** Max plain-text body characters (Meta). */
  textBody: 4096,
  /** Advised max Flow CTA text characters (Meta). */
  flowCta: 30,
  /** Max caller-supplied offer id length; keeps derived control ids within row/button id caps. */
  offerId: 64,
} as const);

/**
 * Content rows per list page: 9 content rows + 1 "See more" control row, which keeps a
 * paginated list within the 10-row total (a list page with "See more" must fit
 * 9 content rows + 1 control row).
 */
export const LIST_PAGE_CONTENT_ROWS = WHATSAPP_PRESENTATION_LIMITS.listRows - 1;

/** Default label for the pagination control row. */
export const SEE_MORE_LABEL = "See more";
