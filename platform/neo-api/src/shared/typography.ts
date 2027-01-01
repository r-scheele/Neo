/**
 * The one type system for every web page Neo serves: put TYPOGRAPHY_CSS first in the page's style block.
 * Each device uses its own system face (San Francisco on Apple, Segoe UI on Windows, Roboto on Android),
 * so no font is downloaded. system-ui comes after them: on some Windows language settings it picks an old face. Sizes and tracking follow apple.com: semibold headings, 17px body.
 * Letter spacing stays small because system faces already adjust their own spacing by size.
 */
export const NEO_FONT_SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, system-ui, "Helvetica Neue", Arial, sans-serif';

/** Every token. A page with a byte budget may take NEO_FONT_SANS alone. */
export const TYPOGRAPHY_CSS = `:root {
      --neo-font-sans: ${NEO_FONT_SANS};
      --neo-font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --neo-text-hero: clamp(2.5rem, 1.4rem + 4.6vw, 5rem);
      --neo-text-title: clamp(2.25rem, 1.6rem + 2.2vw, 3.5rem);
      --neo-text-section: clamp(2rem, 1.6rem + 1.6vw, 3rem);
      --neo-text-subhead: clamp(1.25rem, 1.15rem + 0.45vw, 1.5rem);
      --neo-text-lead: clamp(1.1875rem, 1.1rem + 0.35vw, 1.3125rem);
      --neo-text-body: 1.0625rem;
      --neo-text-small: 0.875rem;
      --neo-text-caption: 0.75rem;
      --neo-weight-regular: 400;
      --neo-weight-strong: 600;
      --neo-leading-display: 1.07;
      --neo-leading-heading: 1.17;
      --neo-leading-body: 1.47;
      --neo-tracking-display: -0.015em;
      --neo-tracking-heading: -0.008em;
    }`;
